
const express = require("express");
const path = require("path");

const app = express();

const PORT = process.env.PORT || 3000;
const PAYSTACK_SECRET_KEY = process.env.PAYSTACK_SECRET_KEY;
const SUPABASE_URL = (process.env.SUPABASE_URL || "").replace(/\/$/, "");
const SUPABASE_SECRET_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

console.log("Paystack configured:", PAYSTACK_SECRET_KEY ? "YES" : "NO");
console.log("Supabase configured:", SUPABASE_URL && SUPABASE_SECRET_KEY ? "YES" : "NO");

/* Block direct public access to paid PDF files */
app.use((req, res, next) => {
    if (req.path.toLowerCase().endsWith(".pdf")) {
        return res.status(403).send("This book requires a verified purchase.");
    }
    next();
});

/* Serve public website files */
app.use(express.static(path.join(__dirname, "public")));

/* Homepage */
app.get("/", (req, res) => {
    res.sendFile(path.join(__dirname, "public", "index.html"));
});

/* Existing purchase button IDs and their exact database titles */
const BOOK_TITLES = {
    shadow: "The Boy Who Sold His Shadow",
    village: "The Village That Forgot Its Name",
    nkrumah: "The History of Osagyefo Dr. Kwame Nkrumah",
    ghana: "The History of Ghana",
    emptyThrone: "The Empty Throne",
    worldWar2: "The History of World War II",
    villageWithoutChildren: "The Village Without Children",
    ancientEgypt: "The History of Ancient Egypt – Volume One"
};

/*
  Supabase helper.
  The sb_secret_ key is used ONLY in the apikey header.
  It is never sent to the browser.
*/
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

    const responseText = await response.text();

    let data = null;

    if (responseText) {
        try {
            data = JSON.parse(responseText);
        } catch {
            data = responseText;
        }
    }

    if (!response.ok) {
        console.error("Supabase error:", response.status, data);
        throw new Error("Supabase request failed.");
    }

    return data;
}

/* Find a published book using its exact title */
async function getPublishedBookByTitle(title) {
    const params = new URLSearchParams({
        select: "id,title,description,price_ghs,pdf_path,cover_path,is_published",
        title: `eq.${title}`,
        is_published: "eq.true",
        limit: "1"
    });

    const books = await supabaseRequest(
        `/rest/v1/books?${params.toString()}`
    );

    return Array.isArray(books) && books.length ? books[0] : null;
}

/* Find a published book using its database ID */
async function getPublishedBookById(id) {
    const params = new URLSearchParams({
        select: "id,title,description,price_ghs,pdf_path,cover_path,is_published",
        id: `eq.${id}`,
        is_published: "eq.true",
        limit: "1"
    });

    const books = await supabaseRequest(
        `/rest/v1/books?${params.toString()}`
    );

    return Array.isArray(books) && books.length ? books[0] : null;
}

/* Generate public cover image URLs */
function getCoverUrl(coverPath) {
    if (!coverPath) return null;

    const safePath = coverPath
        .split("/")
        .map(segment => encodeURIComponent(segment))
        .join("/");

    return `${SUPABASE_URL}/storage/v1/object/public/his-story-covers/${safePath}`;
}

/* Public book catalogue */
app.get("/api/books", async (req, res) => {
    try {
        const params = new URLSearchParams({
            select: "id,title,description,price_ghs,cover_path,category",
            is_published: "eq.true",
            order: "created_at.asc"
        });

        const books = await supabaseRequest(
            `/rest/v1/books?${params.toString()}`
        );

        const catalogue = books.map(book => ({
            id: book.id,
            title: book.title,
            description: book.description,
            price_ghs: book.price_ghs,
            category: book.category,
            cover_url: getCoverUrl(book.cover_path)
        }));

        return res.json(catalogue);

    } catch (error) {
        console.error("Catalogue error:", error);

        return res.status(500).json({
            error: "Unable to load the book catalogue."
        });
    }
});
        return res.json(catalogue);

    } catch (error) {
        console.error("Catalogue error:", error);

        return res.status(500).json({
            error: "Unable to load the book catalogue."
        });
    }
});

/* Initialize Paystack payment */
app.post("/api/initialize", async (req, res) => {
    try {
        if (!PAYSTACK_SECRET_KEY) {
            return res.status(500).json({
                error: "Payment system is not configured."
            });
        }

        const { email, bookId } = req.body;

        if (
            typeof email !== "string" ||
            !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())
        ) {
            return res.status(400).json({
                error: "Please provide a valid email address."
            });
        }

        if (!bookId || !BOOK_TITLES[bookId]) {
            return res.status(400).json({
                error: "Invalid book selected."
            });
        }

        const book = await getPublishedBookByTitle(BOOK_TITLES[bookId]);

        if (!book || !book.pdf_path || Number(book.price_ghs) <= 0) {
            return res.status(404).json({
                error: "This book is currently unavailable."
            });
        }

        const amountInPesewas = Math.round(Number(book.price_ghs) * 100);

        const response = await fetch(
            "https://api.paystack.co/transaction/initialize",
            {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${PAYSTACK_SECRET_KEY}`,
                    "Content-Type": "application/json"
                },
                body: JSON.stringify({
                    email: email.trim(),
                    amount: amountInPesewas,
                    currency: "GHS",
                    callback_url: "https://smartbio-books.onrender.com/api/download",
                    metadata: {
                        bookId: book.id,
                        product: book.title
                    }
                })
            }
        );

        const data = await response.json();

        if (!response.ok || !data.status || !data.data) {
            console.error("Paystack initialization error:", data);

            return res.status(400).json({
                error: data.message || "Unable to initialize payment."
            });
        }

        return res.json({
            authorization_url: data.data.authorization_url,
            reference: data.data.reference
        });

    } catch (error) {
        console.error("Initialize error:", error);

        return res.status(500).json({
            error: "Something went wrong while starting payment."
        });
    }
});

/* Verify payment and deliver the private PDF */
app.get("/api/download", async (req, res) => {
    try {
        if (!PAYSTACK_SECRET_KEY) {
            return res.status(500).send("Payment system is not configured.");
        }

        const reference = req.query.reference;

        if (!reference || typeof reference !== "string") {
            return res.status(400).send("Payment reference is missing.");
        }

        /* Verify transaction directly with Paystack */
        const response = await fetch(
            `https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`,
            {
                method: "GET",
                headers: {
                    Authorization: `Bearer ${PAYSTACK_SECRET_KEY}`
                }
            }
        );

        const data = await response.json();

        if (!response.ok || !data.status || !data.data) {
            console.error("Paystack verification error:", data);
            return res.status(400).send("Unable to verify payment.");
        }

        const transaction = data.data;

        if (transaction.status !== "success") {
            return res.status(400).send("Payment was not successful.");
        }

        if (transaction.currency !== "GHS") {
            return res.status(400).send("Invalid payment currency.");
        }

        /* Identify the purchased book */
        const bookId = transaction.metadata?.bookId;

        if (!bookId) {
            return res.status(400).send("Book information is missing.");
        }

        const book = await getPublishedBookById(bookId);

        if (!book || !book.pdf_path) {
            return res.status(404).send("The purchased book could not be found.");
        }

        /* Confirm that the amount paid matches the current book price */
        const expectedAmount = Math.round(Number(book.price_ghs) * 100);

        if (Number(transaction.amount) !== expectedAmount) {
            return res.status(400).send(
                "Payment amount does not match the book price."
            );
        }

        /* Safely prepare the private storage file path */
        const safePath = book.pdf_path
            .split("/")
            .map(segment => encodeURIComponent(segment))
            .join("/");

        /* Retrieve the PDF directly from the private Supabase bucket */
        const pdfResponse = await fetch(
            `${SUPABASE_URL}/storage/v1/object/his-story-books/${safePath}`,
            {
                method: "GET",
                headers: {
                    apikey: SUPABASE_SECRET_KEY
                }
            }
        );

        if (!pdfResponse.ok) {
            console.error("Private PDF retrieval failed:", pdfResponse.status);
            return res.status(404).send(
                "The book file could not be retrieved."
            );
        }

        const fileBuffer = Buffer.from(await pdfResponse.arrayBuffer());

        if (!fileBuffer.length) {
            return res.status(404).send("The book file is empty.");
        }

        const filename = path.basename(book.pdf_path)
            .replace(/["\r\n]/g, "");

        console.log(`Verified payment and delivered: ${book.title}`);

        res.setHeader("Content-Type", "application/pdf");
        res.setHeader(
            "Content-Disposition",
            `attachment; filename="${filename}"`
        );
        res.setHeader("Content-Length", fileBuffer.length);

        return res.send(fileBuffer);

    } catch (error) {
        console.error("Download error:", error);

        return res.status(500).send(
            "Something went wrong while processing your download."
        );
    }
});

/* =========================================
   HIS-STORY ADMINISTRATOR API
========================================= */

async function verifyAdmin(req, res, next) {
    try {
        const authorization = req.headers.authorization || "";
        const token = authorization.startsWith("Bearer ")
            ? authorization.slice(7)
            : "";

        if (!token) {
            return res.status(401).json({ error: "Please sign in first." });
        }

        const response = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
            headers: {
                apikey: SUPABASE_SECRET_KEY,
                Authorization: `Bearer ${token}`
            }
        });

        if (!response.ok) {
            return res.status(401).json({ error: "Please sign in again." });
        }

        const user = await response.json();

        const params = new URLSearchParams({
            select: "user_id",
            user_id: `eq.${user.id}`,
            limit: "1"
        });

        const admins = await supabaseRequest(
            `/rest/v1/admin_users?${params.toString()}`
        );

        if (!Array.isArray(admins) || admins.length === 0) {
            return res.status(403).json({
                error: "Administrator access denied."
            });
        }

        req.adminUser = user;
        next();

    } catch (error) {
        console.error("Admin verification error:", error);
        return res.status(500).json({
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
                error: "Enter your email and password."
            });
        }

        const response = await fetch(
            `${SUPABASE_URL}/auth/v1/token?grant_type=password`,
            {
                method: "POST",
                headers: {
                    apikey: SUPABASE_SECRET_KEY,
                    "Content-Type": "application/json"
                },
                body: JSON.stringify({
                    email: email.trim(),
                    password
                })
            }
        );

        const data = await response.json();

        if (!response.ok || !data.access_token || !data.user) {
            return res.status(401).json({
                error: "Incorrect email or password."
            });
        }

        const params = new URLSearchParams({
            select: "user_id",
            user_id: `eq.${data.user.id}`,
            limit: "1"
        });

        const admins = await supabaseRequest(
            `/rest/v1/admin_users?${params.toString()}`
        );

        if (!Array.isArray(admins) || admins.length === 0) {
            return res.status(403).json({
                error: "This account is not an administrator."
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
            error: "Administrator login is unavailable."
        });
    }
});


/* LIST BOOKS */
app.get("/api/admin/books", verifyAdmin, async (req, res) => {
    try {
        const books = await supabaseRequest(
            "/rest/v1/books?select=*&order=created_at.desc"
        );

        return res.json(books);

    } catch (error) {
        console.error("Admin books error:", error);
        return res.status(500).json({
            error: "Unable to retrieve books."
        });
    }
});


/* UPLOAD BOOK PDF OR COVER */
app.post(
    "/api/admin/upload",
    verifyAdmin,
    express.raw({
        type: () => true,
        limit: "50mb"
    }),
    async (req, res) => {
        try {
            const bucket = req.query.bucket;
            const filename = req.headers["x-file-name"];
            const contentType = req.headers["content-type"];

            if (!["his-story-books", "his-story-covers"].includes(bucket)) {
                return res.status(400).json({
                    error: "Invalid storage location."
                });
            }

            if (
                typeof filename !== "string" ||
                !Buffer.isBuffer(req.body) ||
                !req.body.length
            ) {
                return res.status(400).json({
                    error: "No file was received."
                });
            }

            const extension = filename.split(".").pop().toLowerCase();

            const validPDF =
                bucket === "his-story-books" &&
                extension === "pdf" &&
                contentType === "application/pdf";

            const validCover =
                bucket === "his-story-covers" &&
                (
                    (extension === "png" && contentType === "image/png") ||
                    (["jpg", "jpeg"].includes(extension) &&
                        contentType === "image/jpeg") ||
                    (extension === "webp" && contentType === "image/webp")
                );

            if (!validPDF && !validCover) {
                return res.status(400).json({
                    error: "This file type is not allowed."
                });
            }

            const safeName = filename
                .replace(/[^a-zA-Z0-9._-]/g, "_")
                .slice(-100);

            const uniqueName =
                `admin/${Date.now()}-${Math.random().toString(36).slice(2)}-${safeName}`;

            const uploadResponse = await fetch(
                `${SUPABASE_URL}/storage/v1/object/${bucket}/${uniqueName}`,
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

            const uploadData = await uploadResponse.json();

            if (!uploadResponse.ok) {
                console.error("Storage upload error:", uploadData);
                return res.status(400).json({
                    error: "File upload failed."
                });
            }

            return res.json({
                success: true,
                path: uniqueName
            });

        } catch (error) {
            console.error("Admin upload error:", error);
            return res.status(500).json({
                error: "Unable to upload this file."
            });
        }
    }
);


/* ADD BOOK */
app.post("/api/admin/books", verifyAdmin, async (req, res) => {
    try {
        const {
            title,
            description,
            category,
            price_ghs,
            pdf_path,
            cover_path,
            is_published
        } = req.body || {};

        if (
            typeof title !== "string" ||
            !title.trim() ||
            typeof category !== "string" ||
            !["history", "stories"].includes(category) ||
            typeof price_ghs !== "number" ||
            !Number.isFinite(price_ghs) ||
            price_ghs <= 0 ||
            typeof pdf_path !== "string" ||
            !pdf_path.startsWith("admin/")
        ) {
            return res.status(400).json({
                error: "Provide a title, category, valid price and uploaded PDF."
            });
        }

        if (
            cover_path &&
            (typeof cover_path !== "string" ||
                !cover_path.startsWith("admin/"))
        ) {
            return res.status(400).json({
                error: "Invalid cover file."
            });
        }

        const result = await supabaseRequest("/rest/v1/books", {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Prefer: "return=representation"
            },
            body: JSON.stringify({
                title: title.trim(),
                description: description || null,
                category,
                price_ghs,
                pdf_path,
                cover_path: cover_path || null,
                is_published: Boolean(is_published)
            })
        });

        return res.status(201).json({
            success: true,
            book: result[0]
        });

    } catch (error) {
        console.error("Add book error:", error);
        return res.status(500).json({
            error: "Unable to add this book."
        });
    }
});


/* EDIT BOOK */
app.patch("/api/admin/books/:id", verifyAdmin, async (req, res) => {
    try {
        const allowedFields = [
            "title",
            "description",
            "category",
            "price_ghs",
            "pdf_path",
            "cover_path",
            "is_published"
        ];

        const updates = {};

        for (const field of allowedFields) {
            if (Object.prototype.hasOwnProperty.call(req.body || {}, field)) {
                updates[field] = req.body[field];
            }
        }

        if (
            Object.keys(updates).length === 0 ||
            (updates.title !== undefined &&
                (typeof updates.title !== "string" || !updates.title.trim())) ||
            (updates.category !== undefined &&
                !["history", "stories"].includes(updates.category)) ||
            (updates.price_ghs !== undefined &&
                (!Number.isFinite(updates.price_ghs) || updates.price_ghs <= 0)) ||
            (updates.pdf_path !== undefined &&
                (typeof updates.pdf_path !== "string" ||
                    !updates.pdf_path.startsWith("admin/"))) ||
            (updates.cover_path !== undefined &&
                updates.cover_path !== null &&
                (typeof updates.cover_path !== "string" ||
                    !updates.cover_path.startsWith("admin/")))
        ) {
            return res.status(400).json({
                error: "The book information is invalid."
            });
        }

        if (updates.title !== undefined) {
            updates.title = updates.title.trim();
        }

        updates.updated_at = new Date().toISOString();

        const result = await supabaseRequest(
            `/rest/v1/books?id=eq.${encodeURIComponent(req.params.id)}`,
            {
                method: "PATCH",
                headers: {
                    "Content-Type": "application/json",
                    Prefer: "return=representation"
                },
                body: JSON.stringify(updates)
            }
        );

        if (!result.length) {
            return res.status(404).json({
                error: "Book not found."
            });
        }

        return res.json({
            success: true,
            book: result[0]
        });

    } catch (error) {
        console.error("Edit book error:", error);
        return res.status(500).json({
            error: "Unable to update this book."
        });
    }
});


/* DELETE BOOK */
app.delete("/api/admin/books/:id", verifyAdmin, async (req, res) => {
    try {
        const params = new URLSearchParams({
            select: "id,pdf_path,cover_path",
            id: `eq.${req.params.id}`
        });

        const books = await supabaseRequest(
            `/rest/v1/books?${params.toString()}`
        );

        if (!books.length) {
            return res.status(404).json({
                error: "Book not found."
            });
        }

        const book = books[0];

        await supabaseRequest(
            `/rest/v1/books?id=eq.${encodeURIComponent(req.params.id)}`,
            { method: "DELETE" }
        );

        const files = [];

        if (book.pdf_path) {
            files.push(book.pdf_path);
        }

        if (book.cover_path) {
            files.push(book.cover_path);
        }

        const storageFiles = [
            {
                bucket: "his-story-books",
                paths: files.filter(path => path === book.pdf_path && path)
            },
            {
                bucket: "his-story-covers",
                paths: files.filter(path => path === book.cover_path && path)
            }
        ];

        for (const item of storageFiles) {
            if (item.paths.length) {
                await supabaseRequest(
                    `/storage/v1/object/${item.bucket}`,
                    {
                        method: "DELETE",
                        headers: {
                            "Content-Type": "application/json"
                        },
                        body: JSON.stringify({
                            prefixes: item.paths
                        })
                    }
                );
            }
        }

        return res.json({
            success: true,
            message: "Book deleted."
        });

    } catch (error) {
        console.error("Delete book error:", error);
        return res.status(500).json({
            error: "Unable to delete this book."
        });
    }
});


/* =========================================
   END ADMINISTRATOR API
========================================= */

/* Start the server */
app.listen(PORT, () => {
    console.log(`His-Story server running on port ${PORT}`);
});
