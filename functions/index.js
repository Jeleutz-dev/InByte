const functions = require("firebase-functions");
const admin = require("firebase-admin");
const crypto = require("crypto");

admin.initializeApp();
const db = admin.firestore();

const ALLOWED_ORIGINS = [
    "https://inbyte.date",
    "https://www.inbyte.date",
    "http://localhost:5173",
    "http://127.0.0.1:5500"
];

function applyCors(req, res) {
    const origin = req.headers.origin;
    if (origin && ALLOWED_ORIGINS.includes(origin)) {
        res.set("Access-Control-Allow-Origin", origin);
    } else if (!origin) {
        res.set("Access-Control-Allow-Origin", "https://inbyte.date");
    }
    res.set("Vary", "Origin");
    res.set("Access-Control-Allow-Methods", "POST, OPTIONS");
    res.set("Access-Control-Allow-Headers", "Content-Type, Authorization");
}

// 1. CREATE CHECKOUT & PENDING INVITE
exports.createCheckout = functions.https.onRequest(async (req, res) => {
    applyCors(req, res);

    if (req.method === "OPTIONS") {
        return res.status(204).send("");
    }

    if (req.method !== "POST") {
        return res.status(405).json({ error: "Method Not Allowed" });
    }

    try {
        const { inviteData, userId } = req.body || {};

        if (!inviteData || !userId) {
            return res.status(400).json({ error: "Missing required invite details." });
        }

        const secretKey = process.env.PAYMONGO_SECRET_KEY;
        if (!secretKey) {
            console.error("Missing PAYMONGO_SECRET_KEY environment variable.");
            return res.status(500).json({ error: "Payment server configuration error." });
        }

        // Create invite document locked in 'pending_payment'
        const { status: _ignoredStatus, ...cleanInviteData } = inviteData;
        const docRef = await db.collection("invites").add({
            ...cleanInviteData,
            userId: userId,
            status: "pending_payment",
            createdAt: admin.firestore.FieldValue.serverTimestamp(),
            updatedAt: Date.now(),
            views: 0
        });

        const authHeader = "Basic " + Buffer.from(secretKey + ":").toString("base64");

        const payload = {
            data: {
                attributes: {
                    send_email_receipt: false,
                    show_description: true,
                    show_line_items: true,
                    payment_method_types: ["card", "gcash", "qrph", "paymaya"],
                    line_items: [
                        {
                            currency: "PHP",
                            amount: 24900, // ₱249.00 in centavos
                            name: "InByte Custom Invitation",
                            quantity: 1,
                            description: "Interactive movie date invite link"
                        }
                    ],
                    success_url: `https://inbyte.date/web-generator/index.html?payment=success&invite_id=${encodeURIComponent(docRef.id)}`,
                    cancel_url: `https://inbyte.date/web-generator/index.html?payment=cancelled&invite_id=${encodeURIComponent(docRef.id)}`,
                    metadata: {
                        inviteId: docRef.id,
                        userId: userId
                    }
                }
            }
        };

        const pmResponse = await fetch("https://api.paymongo.com/v1/checkout_sessions", {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "Authorization": authHeader
            },
            body: JSON.stringify(payload)
        });

        const pmData = await pmResponse.json();

        if (!pmResponse.ok) {
            console.error("PayMongo API error:", JSON.stringify(pmData));
            return res.status(pmResponse.status).json({
                error: pmData?.errors?.[0]?.detail || "Failed to create PayMongo checkout session."
            });
        }

        const checkoutUrl = pmData?.data?.attributes?.checkout_url;
        if (!checkoutUrl) {
            console.error("Unexpected PayMongo response structure:", JSON.stringify(pmData));
            return res.status(502).json({ error: "PayMongo did not return a checkout URL." });
        }

        return res.status(200).json(pmData);
    } catch (error) {
        console.error("PayMongo / Firestore Error:", error);
        return res.status(500).json({ error: "Failed to initialize checkout." });
    }
});

// 2. SECURE PAYMONGO WEBHOOK LISTENER
exports.paymongoWebhook = functions.https.onRequest(async (req, res) => {
    if (req.method !== "POST") {
        return res.status(405).send("Method Not Allowed");
    }

    const signatureHeader = req.headers["paymongo-signature"];
    const webhookSecret = process.env.PAYMONGO_WEBHOOK_SECRET;

    if (!signatureHeader || !webhookSecret) {
        return res.status(400).send("Missing signature header or secret.");
    }

    const signatureParts = signatureHeader.split(",").reduce((acc, part) => {
        const idx = part.indexOf("=");
        if (idx > -1) {
            const key = part.slice(0, idx).trim();
            const value = part.slice(idx + 1).trim();
            acc[key] = value;
        }
        return acc;
    }, {});

    const timestamp = signatureParts.t;
    const receivedSig = signatureParts.li || signatureParts.te;
    const rawPayload = req.rawBody ? req.rawBody.toString("utf8") : JSON.stringify(req.body);

    if (!timestamp || !receivedSig) {
        return res.status(400).send("Malformed signature header.");
    }

    const computedSig = crypto
        .createHmac("sha256", webhookSecret)
        .update(`${timestamp}.${rawPayload}`)
        .digest("hex");

    const receivedBuf = Buffer.from(receivedSig, "utf8");
    const computedBuf = Buffer.from(computedSig, "utf8");
    if (receivedBuf.length !== computedBuf.length || !crypto.timingSafeEqual(receivedBuf, computedBuf)) {
        console.error("Invalid Webhook Signature.");
        return res.status(401).send("Invalid signature.");
    }

    const event = req.body?.data;
    const eventType = event?.attributes?.type;

    if (eventType === "checkout_session.payment.paid") {
        const sessionData = event.attributes.data;
        const inviteId = sessionData?.attributes?.metadata?.inviteId;

        if (inviteId) {
            await db.collection("invites").doc(inviteId).set({
                status: "active",
                paidAt: Date.now(),
                updatedAt: Date.now()
            }, { merge: true });
            console.log(`Invite ${inviteId} successfully activated via verified payment.`);
        }
    }

    return res.status(200).json({ received: true });
});