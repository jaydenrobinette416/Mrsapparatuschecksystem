const { MongoClient, ObjectId } = require("mongodb");

let cachedDb = null;

async function connectToDatabase() {
  if (cachedDb) return cachedDb;

  if (!process.env.MONGODB_URI) {
    throw new Error("Missing MONGODB_URI environment variable");
  }

  const client = new MongoClient(process.env.MONGODB_URI);
  await client.connect();
  cachedDb = client.db("ApparatusCheck");
  return cachedDb;
}

function getEasternDate() {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(new Date());
  const values = {};
  parts.forEach(part => {
    if (part.type !== "literal") values[part.type] = part.value;
  });
  return `${values.year}-${values.month}-${values.day}`;
}

function cleanBase(value) {
  const base = String(value || "")
    .trim()
    .toUpperCase()
    .replace(/^BASE\s*/i, "");
  return ["93", "98"].includes(base) ? base : "";
}

module.exports = async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,DELETE,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") return res.status(200).end();

  try {
    const db = await connectToDatabase();
    const base = cleanBase(req.method === "GET" || req.method === "DELETE"
      ? req.query.base
      : req.body && req.body.base);

    if (!base) {
      return res.status(400).json({ ok: false, error: "A valid base is required" });
    }

    const date = getEasternDate();
    const duties = db.collection("baseDutyItems");
    const checks = db.collection("baseDutyChecks");

    if (req.method === "GET") {
      const [items, check] = await Promise.all([
        duties.find({ base, active: { $ne: false } }).sort({ order: 1, createdAt: 1 }).toArray(),
        checks.findOne({ base, checkDate: date })
      ]);

      return res.status(200).json({
        ok: true,
        base,
        date,
        duties: items,
        completedDutyIds: check ? check.completedDutyIds || [] : [],
        checkedBy: check ? check.checkedBy || "" : "",
        checkedAt: check ? check.checkedAt || null : null
      });
    }

    if (req.method === "POST") {
      const body = req.body || {};

      if (body.action === "add-duty") {
        const name = String(body.name || "").trim();
        if (!name || name.length > 200) {
          return res.status(400).json({ ok: false, error: "Duty name must be 1 to 200 characters" });
        }

        const order = await duties.countDocuments({ base, active: { $ne: false } });
        const result = await duties.insertOne({
          base,
          name,
          order,
          active: true,
          createdAt: new Date()
        });
        return res.status(201).json({ ok: true, id: result.insertedId });
      }

      if (body.action === "save-check") {
        const items = await duties.find({ base, active: { $ne: false } }, { projection: { _id: 1 } }).toArray();
        const validIds = new Set(items.map(item => String(item._id)));
        const completedDutyIds = Array.isArray(body.completedDutyIds)
          ? [...new Set(body.completedDutyIds.map(String).filter(id => validIds.has(id)))]
          : [];
        const now = new Date();

        await checks.updateOne(
          { base, checkDate: date },
          {
            $set: {
              base,
              checkDate: date,
              completedDutyIds,
              checkedBy: String(body.checkedBy || "").trim().slice(0, 120),
              checkedAt: now,
              updatedAt: now
            },
            $setOnInsert: { createdAt: now }
          },
          { upsert: true }
        );
        return res.status(200).json({ ok: true, date, checkedAt: now });
      }

      return res.status(400).json({ ok: false, error: "Unknown action" });
    }

    if (req.method === "DELETE") {
      const id = String(req.query.id || "").trim();
      if (!ObjectId.isValid(id)) {
        return res.status(400).json({ ok: false, error: "A valid duty id is required" });
      }

      await duties.updateOne(
        { _id: new ObjectId(id), base },
        { $set: { active: false, updatedAt: new Date() } }
      );
      return res.status(200).json({ ok: true });
    }

    return res.status(405).json({ ok: false, error: "Method not allowed" });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
};
