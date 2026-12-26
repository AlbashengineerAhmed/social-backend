/**
 * @fileoverview User Authentication & Password Recovery Service
 * @module modules/auth/service/login.service
 * @description Implements credential validation, Google OAuth verification,
 * JWT token issuance/refreshing, and OTP-driven password resets.
 */

import { asyncHandler } from "../../../utils/response/error.response.js";
import { successResponse } from "../../../utils/response/success.response.js";
import * as dbService from "../../../DB/db.service.js";
import { providerTypes, roleTypes, userModel } from "../../../DB/model/User.model.js";
import { compareHash, generateHash } from "../../../utils/security/hash.security.js";
import { decodedToken, generateToken, tokenTypes } from "../../../utils/security/token.security.js";
import { OAuth2Client } from "google-auth-library";
import { emailEvent } from "../../../utils/events/email.event.js";

/**
 * Builds signed access/refresh tokens and a sanitized user payload for auth responses.
 * @param {import('mongoose').Document|Object} user - Authenticated user document
 * @returns {{ access_token: string, refresh_token: string, user: Object }}
 */
const buildAuthSession = (user) => {
    const access_signature = user.role === roleTypes.admin ? process.env.ADMIN_ACCESS_TOKEN : process.env.USER_ACCESS_TOKEN;
    const refresh_signature = user.role === roleTypes.admin ? process.env.ADMIN_REFRESH_TOKEN : process.env.USER_REFRESH_TOKEN;

    const access_token = generateToken({
        payload: { id: user._id, role: user.role },
        signature: access_signature
    });

    const refresh_token = generateToken({
        payload: { id: user._id, role: user.role },
        signature: refresh_signature,
        expiresIn: 31536000
    });

    const safeUser = user.toObject ? user.toObject() : { ...user };
    delete safeUser.password;
    delete safeUser.confirmEmailOTP;
    delete safeUser.resetPasswordOTP;

    return { access_token, refresh_token, user: safeUser };
};

/**
 * Resolves and verifies a Google OAuth payload from either a credential idToken or an authorization code.
 * @param {{ idToken?: string, code?: string }} params
 * @returns {Promise<import('google-auth-library').TokenPayload>}
 */
const verifyGoogleAuthPayload = async ({ idToken, code }) => {
    const clientId = process.env.CLIENT_ID;
    const clientSecret = process.env.CLIENT_SECRET;

    if (!clientId) {
        throw new Error("Google OAuth CLIENT_ID is not configured on the server", { cause: 500 });
    }

    const client = new OAuth2Client(clientId, clientSecret, "postmessage");
    let resolvedIdToken = idToken;

    if (!resolvedIdToken && code) {
        if (!clientSecret) {
            throw new Error("Google OAuth CLIENT_SECRET is not configured on the server", { cause: 500 });
        }
        const { tokens } = await client.getToken(code);
        resolvedIdToken = tokens?.id_token;
    }

    if (!resolvedIdToken) {
        throw new Error("Google identity token could not be retrieved", { cause: 400 });
    }

    const ticket = await client.verifyIdToken({
        idToken: resolvedIdToken,
        audience: clientId
    });
    return ticket.getPayload();
};

/**
 * Authenticates user credentials and generates access/refresh tokens.
 * @route POST /auth/login
 */
export const login = asyncHandler(async (req, res, next) => {
    const { email, password } = req.body;

    const user = await dbService.findOne({
        model: userModel,
        filter: { email }
    });

    if (!user) {
        return next(new Error("In-valid account", { cause: 404 }));
    }

    if (user.isDeleted) {
        return next(new Error("Your account has been suspended or banned by an administrator", { cause: 403 }));
    }

    if (!user.confirmEmail) {
        return next(new Error("Please confirm your email first", { cause: 400 }));
    }

    if (user.provider === providerTypes.google && !user.password) {
        return next(new Error("This account uses Google Sign-In. Please continue with Google.", { cause: 400 }));
    }

    if (!user.password || !compareHash({ plainText: password, hashValue: user.password })) {
        return next(new Error("In-valid login data", { cause: 400 }));
    }

    return successResponse({ res, data: buildAuthSession(user) });
});

/**
 * Authenticates user via Google OAuth 2.0 (ID token or Authorization Code).
 * Creates an account if not found or links existing verified account cleanly.
 * @route POST /auth/loginWithGmail
 */
export const loginWithGmail = asyncHandler(async (req, res, next) => {
    const { idToken, code } = req.body;

    let payload;
    try {
        payload = await verifyGoogleAuthPayload({ idToken, code });
    } catch (err) {
        return next(new Error(err?.message || "Invalid Google credentials", { cause: err?.cause || 401 }));
    }

    if (!payload?.email_verified || !payload?.email) {
        return next(new Error("In-valid google account", { cause: 400 }));
    }

    const normalizedEmail = payload.email.toLowerCase().trim();
    let user = await dbService.findOne({
        model: userModel,
        filter: { email: normalizedEmail }
    });

    if (user?.isDeleted) {
        return next(new Error("Your account has been suspended or banned by an administrator", { cause: 403 }));
    }

    if (!user) {
        // Ensure firstName & lastName satisfy User.model minlength (2) & maxlength (50)
        const fallbackName = (payload.name || normalizedEmail.split("@")[0] || "Google User").trim();
        const nameParts = fallbackName.split(/\s+/);
        const rawFirst = (payload.given_name || nameParts[0] || "User").trim();
        const rawLast = (payload.family_name || nameParts.slice(1).join(" ") || rawFirst).trim();
        const firstName = (rawFirst.length >= 2 ? rawFirst : `${rawFirst} User`).slice(0, 50);
        const lastName = (rawLast.length >= 2 ? rawLast : `${rawLast} User`).slice(0, 50);

        user = await dbService.create({
            model: userModel,
            data: {
                firstName,
                lastName,
                email: normalizedEmail,
                image: payload.picture ? { secure_url: payload.picture } : undefined,
                confirmEmail: true,
                provider: providerTypes.google
            }
        });
    } else {
        // If user registered previously with unverified email or lacks avatar, update cleanly
        const updates = {};
        if (!user.confirmEmail) {
            updates.confirmEmail = true;
            updates.$unset = { confirmEmailOTP: 0 };
        }
        if (!user.image?.secure_url && payload.picture) {
            updates.image = { secure_url: payload.picture };
        }
        if (Object.keys(updates).length > 0) {
            user = await dbService.findOneAndUpdate({
                model: userModel,
                filter: { _id: user._id },
                data: updates,
                options: { new: true }
            });
        }
    }

    return successResponse({ res, data: buildAuthSession(user) });
});

/**
 * Issues a fresh access token using a valid refresh token.
 * @route GET /auth/refresh-token
 */
export const refreshToken = asyncHandler(async (req, res, next) => {
    const user = await decodedToken({
        authorization: req.headers.authorization,
        tokenType: tokenTypes.refresh,
        next
    });

    const access_token = generateToken({
        payload: { id: user._id, role: user.role },
        signature: user.role === roleTypes.admin ? process.env.ADMIN_ACCESS_TOKEN : process.env.USER_ACCESS_TOKEN
    });

    return successResponse({ res, data: { access_token } });
});

/**
 * Initiates password reset flow by emailing an OTP to the account.
 * @route PATCH /auth/forgot-password
 */
export const forgotPassword = asyncHandler(async (req, res, next) => {
    const { email } = req.body;

    const user = await dbService.findOne({
        model: userModel,
        filter: { email }
    });

    if (!user) {
        return next(new Error("In-valid account", { cause: 404 }));
    }

    emailEvent.emit("forgotPassword", { id: user._id, email });

    return successResponse({ res, data: {} });
});

/**
 * Validates the reset password OTP without updating the password yet.
 * @route PATCH /auth/validate-forgot-password
 */
export const validateForgotPassword = asyncHandler(async (req, res, next) => {
    const { email, code } = req.body;

    const user = await dbService.findOne({
        model: userModel,
        filter: { email }
    });

    if (!user) {
        return next(new Error("In-valid account", { cause: 404 }));
    }

    if (!compareHash({ plainText: code, hashValue: user.resetPasswordOTP })) {
        return next(new Error("In-valid reset code", { cause: 400 }));
    }

    return successResponse({ res, data: {} });
});

/**
 * Resets account password and invalidates existing JWT sessions.
 * @route PATCH /auth/reset-password
 */
export const resetPassword = asyncHandler(async (req, res, next) => {
    const { email, code, password } = req.body;

    const user = await dbService.findOne({
        model: userModel,
        filter: { email }
    });

    if (!user) {
        return next(new Error("In-valid account", { cause: 404 }));
    }

    if (!compareHash({ plainText: code, hashValue: user.resetPasswordOTP })) {
        return next(new Error("In-valid reset code", { cause: 400 }));
    }

    await dbService.updateOne({
        model: userModel,
        filter: { email },
        data: {
            password: generateHash({ plainText: password }),
            changeCredentialsTime: Date.now(),
            $unset: { resetPasswordOTP: 0 }
        }
    });

    return successResponse({ res, data: {} });
});
