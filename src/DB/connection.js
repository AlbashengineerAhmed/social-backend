/**
 * @fileoverview MongoDB Database Connection Service
 * @module DB/connection
 * @description Establishes and caches the MongoDB connection using Mongoose for both local and serverless (Vercel) runtimes.
 */

import mongoose from "mongoose";

let cachedPromise = null;

/**
 * Initializes or reuses the connection to the MongoDB instance specified in process.env.DB_URI.
 * @returns {Promise<typeof mongoose>} Mongoose instance promise
 */
const connectDB = async () => {
    if (mongoose.connection.readyState === 1) {
        return mongoose;
    }

    if (!process.env.DB_URI) {
        throw new Error("DB_URI is not configured in environment variables");
    }

    if (!cachedPromise) {
        cachedPromise = mongoose.connect(process.env.DB_URI)
            .then((conn) => {
                console.log("DB connected successfully");
                return conn;
            })
            .catch((err) => {
                cachedPromise = null;
                console.log("Fail to connect DB", err);
                throw err;
            });
    }

    return cachedPromise;
};

export default connectDB;
