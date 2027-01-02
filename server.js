
const express = require("express");
const path = require("path");
const crypto = require("crypto");

const app = express();

const PORT = process.env.PORT || 3000;
const PAYSTACK_SECRET_KEY = process.env.PAYSTACK_SECRET_KEY;
const SUPABASE_URL = (process.env.SUPABASE_URL || "").replace(/\/$/, "");
const SUPABASE_SECRET_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

app.use(express.json({ limit: "2mb" }));
app.use(express.urlencoded({ extended: true }));

console.log("Paystack configured:", PAYSTACK_SECRET_KEY ? "YES" : "NO");
console.log("Supabase configured:", SUPABASE_URL && SUPABASE_SECRET_KEY ? "YES" : "NO");

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function validUUID(value) {
    return typeof value === "string" && UUID_PATTERN.test(value);
}

function safeStoragePath(value) {
    if (typeof value !== "string" || !value.trim()) {
        throw new Error("Invalid storage file path.");
    }

    const parts = value.split("/");

    if (value.startsWith("/") || parts.some(part => !part || part === "." || part === "..")) {
        throw new Error("Invalid storage file path.");
    }

    return parts.map(part => encodeURIComponent(part)).join("/");
}

async function readResponse(response) {
    const text = await response.text();
    if (!text) return null;

    try {
        return JSON.parse(text);
    } catch {
        return text;
    }
}

async function supabaseRequest(endpoint, options = {}) {
    if (!SUPABASE_URL || !SUPABASE_SECRET_KEY) {
        throw new Error("Supabase configuration is missing.");
    }

    const response = await fetch(`${SUPABASE_URL}${endpoint}`, {
        ...options,
        headers: {
            apikey: SUPABASE_SECRET_KEY,
            ...(options.headers || {})
        }
    });

    const data = await readResponse(response);

    if (!response.ok) {
        console.error("Supabase error:", response.status, data);
        throw new Error("Supabase request failed.");
    }

    return data;
}

/* Block direct public access to paid PDF files */

app.use((req, res, next) => {
    if (req.path.toLowerCase().endsWith(".pdf")) {
        return res.status(403).send("This book requires a verified purchase.");
    }
    next();
});

/* Serve public website files */

app.use(express.static(path.join(__dirname, "public")));

app.get("/", (req, res) => {
    res.sendFile(path.join(__dirname, "public", "index.html"));
});

/* Book database helpers */

async function getPublishedBookById(id) {
    const params = new URLSearchParams({
        select: "id,title,description,price_ghs,pdf_path,cover_path,category,is_published",
        id: `eq.${id}`,
        is_published: "eq.true",
        limit: "1"
    });

    const books = await supabaseRequest(`/rest/v1/books?${params.toString()}`);
    return Array.isArray(books) && books.length ? books[0] : null;
}

async function getBookById(id) {
    const params = new URLSearchParams({
        select: "id,title,description,price_ghs,pdf_path,cover_path,category,is_published",
        id: `eq.${id}`,
        limit: "1"
    });

    const books = await supabaseRequest(`/rest/v1/books?${params.toString()}`);
    return Array.isArray(books) && books.length ? books[0] : null;
}

function getCoverUrl(coverPath) {
    if (!coverPath) return null;

    const safePath = safeStoragePath(coverPath);

    return `${SUPABASE_URL}/storage/v1/object/public/his-story-covers/${safePath}`;
}

/* PUBLIC BOOK CATALOGUE */

app.get("/api/books", async (req, res) => {
    try {
        const params = new URLSearchParams({
            select: "id,title,description,price_ghs,cover_path,category",
            is_published: "eq.true",
            order: "created_at.asc"
        });

        const books = await supabaseRequest(`/rest/v1/books?${params.toString()}`);

        return res.json(books.map(book => ({
            id: book.id,
            title: book.title,
            description: book.description,
            price_ghs: book.price_ghs,
            category: book.category,
            cover_url: getCoverUrl(book.cover_path)
        })));

    } catch (error) {
        console.error("Catalogue error:", error);
        return res.status(500).json({
            error: "Unable to load the book catalogue."
        });
    }
});

/* ADMINISTRATOR AUTHENTICATION */

async function verifyAdmin(req, res, next) {
    try {
        const authorization = req.headers.authorization || "";
        const match = authorization.match(/^Bearer\s+(.+)$/i);

        if (!match) {
            return res.status(401).json({
                success: false,
                error: "Administrator login is required."
            });
        }

        const accessToken = match[1];

        const userResponse = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
            headers: {
                apikey: SUPABASE_SECRET_KEY,
                Authorization: `Bearer ${accessToken}`
            }
        });

        const user = await readResponse(userResponse);

        if (!userResponse.ok || !user || !user.id) {
            return res.status(401).json({
                success: false,
                error: "Your administrator session has expired."
            });
        }

        const params = new URLSearchParams({
            select: "user_id",
            user_id: `eq.${user.id}`,
            limit: "1"
        });

        const admins = await supabaseRequest(`/rest/v1/admin_users?${params.toString()}`);

        if (!Array.isArray(admins) || admins.length === 0) {
            return res.status(403).json({
                success: false,
                error: "This account is not an authorized administrator."
            });
        }

        req.adminUser = user;
        next();

    } catch (error) {
        console.error("Admin verification error:", error);
        return res.status(500).json({
            success: false,
            error: "Unable to verify administrator access."
        });
    }
}

/* ADMIN LOGIN */

app.post("/api/admin/login", async (req, res) => {
    try {
        const { email, password } = req.body || {};

        if (
            typeof email !== "string" ||
            typeof password !== "string" ||
            !email.trim() ||
            !password
        ) {
            return res.status(400).json({
                success: false,
                error: "Enter your email address and password."
            });
        }

        const response = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=password`, {
            method: "POST",
            headers: {
                apikey: SUPABASE_SECRET_KEY,
                "Content-Type": "application/json"
            },
            body: JSON.stringify({
                email: email.trim(),
                password
            })
        });

        const data = await readResponse(response);

        if (!response.ok || !data || !data.access_token || !data.user) {
            return res.status(401).json({
                success: false,
                error: "Login failed. Check your email and password."
            });
        }

        const params = new URLSearchParams({
            select: "user_id",
            user_id: `eq.${data.user.id}`,
            limit: "1"
        });

        const admins = await supabaseRequest(`/rest/v1/admin_users?${params.toString()}`);

        if (!Array.isArray(admins) || admins.length === 0) {
            return res.status(403).json({
                success: false,
                error: "This account is not an authorized administrator."
            });
        }

        return res.json({
            success: true,
            access_token: data.access_token,
            refresh_token: data.refresh_token,
            email: data.user.email
        });

    } catch (error) {
        console.error("Admin login error:", error);
        return res.status(500).json({
            success: false,
            error: "Unable to complete administrator login."
        });
    }
});

/* ADMIN: LIST BOOKS */

app.get("/api/admin/books", verifyAdmin, async (req, res) => {
    try {
        const params = new URLSearchParams({
            select: "id,title,description,price_ghs,pdf_path,cover_path,category,is_published,created_at",
            order: "created_at.asc"
        });

        const books = await supabaseRequest(`/rest/v1/books?${params.toString()}`);
        return res.json(books);

    } catch (error) {
        console.error("Admin book list error:", error);
        return res.status(500).json({
            success: false,
            error: "Unable to load administrator books."
        });
    }
});

/* ADMIN: UPLOAD PDF OR COVER */

app.post("/api/admin/upload", verifyAdmin, express.raw({
    type: "*/*",
    limit: "100mb"
}), async (req, res) => {
    try {
        const bucket = req.query.bucket;
        const contentType = req.headers["content-type"] || "";
        const originalName = req.headers["x-file-name"];

        if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
            return res.status(400).json({
                success: false,
                error: "No file was received."
            });
        }

        if (typeof originalName !== "string" || !originalName.trim()) {
            return res.status(400).json({
                success: false,
                error: "The file name is missing."
            });
        }

        const safeName = path.basename(originalName).replace(/[^a-zA-Z0-9._-]/g, "_");

        if (!safeName || safeName === "." || safeName === "..") {
            return res.status(400).json({
                success: false,
                error: "Invalid file name."
            });
        }

        if (bucket === "his-story-books") {
            if (contentType !== "application/pdf") {
                return res.status(400).json({
                    success: false,
                    error: "Only PDF files are allowed."
                });
            }
        } else if (bucket === "his-story-covers") {
            if (!["image/png", "image/jpeg", "image/webp"].includes(contentType)) {
                return res.status(400).json({
                    success: false,
                    error: "Only PNG, JPG and WEBP covers are allowed."
                });
            }
        } else {
            return res.status(400).json({
                success: false,
                error: "Invalid storage bucket."
            });
        }

        const filePath = `admin/${crypto.randomUUID()}-${safeName}`;
        const encodedPath = safeStoragePath(filePath);

        const uploadResponse = await fetch(
            `${SUPABASE_URL}/storage/v1/object/${bucket}/${encodedPath}`,
            {
                method: "POST",
                headers: {
                    apikey: SUPABASE_SECRET_KEY,
                    "Content-Type": contentType,
                    "x-upsert": "false"
                },
                body: req.body
            }
        );

        const uploadData = await readResponse(uploadResponse);

        if (!uploadResponse.ok) {
            console.error("Storage upload error:", uploadData);
            return res.status(500).json({
                success: false,
                error: "The file could not be uploaded."
            });
        }

        return res.json({
            success: true,
            path: filePath
        });

    } catch (error) {
        console.error("Admin upload error:", error);
        return res.status(500).json({
            success: false,
            error: "Something went wrong during file upload."
        });
    }
});

/* VALIDATE BOOK DETAILS */

function validateBookDetails(book, isNew = false) {
    if (
        !book ||
        typeof book.title !== "string" ||
        !book.title.trim() ||
        book.title.trim().length > 200
    ) {
        return "Enter a valid book title.";
    }

    const price = Number(book.price_ghs);

    if (!Number.isFinite(price) || price <= 0) {
        return "Enter a valid book price.";
    }

    if (!["history", "stories"].includes(book.category)) {
        return "Choose a valid book category.";
    }

    if (book.description !== undefined && typeof book.description !== "string") {
        return "Invalid book description.";
    }

    if (
        book.is_published !== undefined &&
        typeof book.is_published !== "boolean"
    ) {
        return "Invalid publication status.";
    }

    if (
        isNew &&
        (
            typeof book.pdf_path !== "string" ||
            !book.pdf_path.startsWith("admin/")
        )
    ) {
        return "Upload the book PDF before saving.";
    }

    if (
        book.pdf_path !== undefined &&
        (typeof book.pdf_path !== "string" || !book.pdf_path.trim())
    ) {
        return "Invalid PDF file path.";
    }

    if (
        book.cover_path !== undefined &&
        book.cover_path !== null &&
        typeof book.cover_path !== "string"
    ) {
        return "Invalid cover file path.";
    }

    return null;
}

/* ADMIN: ADD BOOK */

app.post("/api/admin/books", verifyAdmin, async (req, res) => {
    try {
        const book = req.body || {};
        const validationError = validateBookDetails(book, true);

        if (validationError) {
            return res.status(400).json({
                success: false,
                error: validationError
            });
        }

        const newBook = {
            title: book.title.trim(),
            description: book.description || null,
            category: book.category,
            price_ghs: Number(book.price_ghs),
            pdf_path: book.pdf_path,
            cover_path: book.cover_path || null,
            is_published: book.is_published !== false
        };

        const result = await supabaseRequest("/rest/v1/books", {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Prefer: "return=representation"
            },
            body: JSON.stringify(newBook)
        });

        return res.status(201).json({
            success: true,
            book: Array.isArray(result) ? result[0] : result
        });

    } catch (error) {
        console.error("Admin add book error:", error);
        return res.status(500).json({
            success: false,
            error: "Unable to add this book."
        });
    }
});

/* ADMIN: UPDATE BOOK */

app.patch("/api/admin/books/:id", verifyAdmin, async (req, res) => {
    try {
        const id = req.params.id;

        if (!validUUID(id)) {
            return res.status(400).json({
                success: false,
                error: "Invalid book ID."
            });
        }

        const input = req.body || {};
        const allowedFields = [
            "title",
            "description",
            "category",
            "price_ghs",
            "pdf_path",
            "cover_path",
            "is_published"
        ];

        const update = {};

        for (const field of allowedFields) {
            if (Object.prototype.hasOwnProperty.call(input, field)) {
                update[field] = input[field];
            }
        }

        if (!Object.keys(update).length) {
            return res.status(400).json({
                success: false,
                error: "No changes were provided."
            });
        }

        if (
            update.title !== undefined &&
            (
                typeof update.title !== "string" ||
                !update.title.trim() ||
                update.title.trim().length > 200
            )
        ) {
            return res.status(400).json({
                success: false,
                error: "Enter a valid book title."
            });
        }

        if (update.title !== undefined) update.title = update.title.trim();

        if (
            update.description !== undefined &&
            typeof update.description !== "string" &&
            update.description !== null
        ) {
            return res.status(400).json({
                success: false,
                error: "Invalid book description."
            });
        }

        if (
            update.category !== undefined &&
            !["history", "stories"].includes(update.category)
        ) {
            return res.status(400).json({
                success: false,
                error: "Choose a valid category."
            });
        }

        if (update.price_ghs !== undefined) {
            const price = Number(update.price_ghs);

            if (!Number.isFinite(price) || price <= 0) {
                return res.status(400).json({
                    success: false,
                    error: "Enter a valid book price."
                });
            }

            update.price_ghs = price;
        }

        if (
            update.is_published !== undefined &&
            typeof update.is_published !== "boolean"
        ) {
            return res.status(400).json({
                success: false,
                error: "Invalid publication status."
            });
        }

        if (
            update.pdf_path !== undefined &&
            (typeof update.pdf_path !== "string" || !update.pdf_path.trim())
        ) {
            return res.status(400).json({
                success: false,
                error: "Invalid PDF path."
            });
        }

        if (
            update.cover_path !== undefined &&
            update.cover_path !== null &&
            typeof update.cover_path !== "string"
        ) {
            return res.status(400).json({
                success: false,
                error: "Invalid cover file path."
            });
        }

        const params = new URLSearchParams({ id: `eq.${id}` });

        const result = await supabaseRequest(
            `/rest/v1/books?${params.toString()}`,
            {
                method: "PATCH",
                headers: {
                    "Content-Type": "application/json",
                    Prefer: "return=representation"
                },
                body: JSON.stringify(update)
            }
        );

        if (!Array.isArray(result) || result.length === 0) {
            return res.status(404).json({
                success: false,
                error: "Book not found."
            });
        }

        return res.json({
            success: true,
            book: result[0]
        });

    } catch (error) {
        console.error("Admin update book error:", error);
        return res.status(500).json({
            success: false,
            error: "Unable to update this book."
        });
    }
});

/* ADMIN: SAFE DELETE - UNPUBLISH ONLY */

app.delete("/api/admin/books/:id", verifyAdmin, async (req, res) => {
    try {
        const id = req.params.id;

        if (!validUUID(id)) {
            return res.status(400).json({
                success: false,
                error: "Invalid book ID."
            });
        }

        const params = new URLSearchParams({ id: `eq.${id}` });

        const result = await supabaseRequest(
            `/rest/v1/books?${params.toString()}`,
            {
                method: "PATCH",
                headers: {
                    "Content-Type": "application/json",
                    Prefer: "return=representation"
                },
                body: JSON.stringify({ is_published: false })
            }
        );

        if (!Array.isArray(result) || result.length === 0) {
            return res.status(404).json({
                success: false,
                error: "Book not found."
            });
        }

        return res.json({
            success: true,
            archived: true,
            message: "Book unpublished. Its files and record were retained."
        });

    } catch (error) {
        console.error("Admin archive book error:", error);
        return res.status(500).json({
            success: false,
            error: "Unable to unpublish this book."
        });
    }
});
