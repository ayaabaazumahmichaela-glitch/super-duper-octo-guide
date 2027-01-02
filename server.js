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

/* Find a book by database ID, including unpublished books.
   This allows a customer who has already paid to finish downloading
   even if the administrator later unpublishes the book. */
async function getBookById(id) {
    const params = new URLSearchParams({
        select: "id,title,description,price_ghs,pdf_path,cover_path,is_published",
        id: `eq.${id}`,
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

/* Initialize Paystack payment using the database book ID */
app.post("/api/initialize", async (req, res) => {
    try {
        if (!PAYSTACK_SECRET_KEY) {
            return res.status(500).json({
                error: "Payment system is not configured."
            });
        }

        const { email, bookId } = req.body || {};

        if (
            typeof email !== "string" ||
            !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())
        ) {
            return res.status(400).json({
                error: "Please provide a valid email address."
            });
        }

        if (
            typeof bookId !== "string" ||
            !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(bookId)
        ) {
            return res.status(400).json({
                error: "Invalid book selected."
            });
        }

        const book = await getPublishedBookById(bookId);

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
                        product: book.title,
                        bookPricePesewas: amountInPesewas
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

        const book = await getBookById(bookId);

        if (!book || !book.pdf_path) {
            return res.status(404).send("The purchased book could not be found.");
        }

        /* Confirm the amount matches the price recorded in Paystack metadata.
           Fall back to the current database price for older transactions. */
        const expectedAmount = Number(
            transaction.metadata?.bookPricePesewas ||
            Math.round(Number(book.price_ghs) * 100)
        );

        if (
            !Number.isSafeInteger(expectedAmount) ||
            Number(transaction.amount) !== expectedAmount
        ) {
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
