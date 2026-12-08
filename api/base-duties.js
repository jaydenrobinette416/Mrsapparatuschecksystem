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

function cleanShift(value, base, allowAll = false) {
  const shift = String(value || "").trim().toUpperCase();
  if (allowAll && (!shift || shift === "ALL")) return "ALL";
  if (base === "93") return ["DAY", "NIGHT", "GENERAL"].includes(shift) ? shift : "";
  return ["DAY", "MINI", "NIGHT"].includes(shift) ? shift : "";
}

function getEasternWeekday() {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    weekday: "long"
  }).format(new Date()).toUpperCase();
}

function normalizeDays(value) {
  const weekdays = ["MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY", "FRIDAY", "SATURDAY", "SUNDAY"];
  if (!Array.isArray(value)) return [];
  return [...new Set(value.map(day => String(day).trim().toUpperCase()).filter(day => weekdays.includes(day)))];
}

function parseOptionalOrder(value) {
  if (value === undefined || value === null || String(value).trim() === "") return null;
  const order = Number(value);
  return Number.isInteger(order) && order > 0 ? order : NaN;
}

function buildDutyFilter(base, shift, day) {
  const validShifts = [{ shift }, { shift: { $exists: false } }];
  if (base === "93" && shift !== "GENERAL") validShifts.push({ shift: "GENERAL" });
  const filter = {
    base,
    active: { $ne: false },
    $and: [
      { $or: validShifts }
    ]
  };

  if (day) {
    filter.$and.push({
      $or: [
        { days: { $exists: false } },
        { days: { $size: 0 } },
        { days: day }
      ]
    });
  }

  return filter;
}

function findLatestCheck(collection, filter) {
  return collection.find(filter)
    .sort({ submittedAt: -1, checkedAt: -1, createdAt: -1 })
    .limit(1)
    .next();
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

    const view = req.method === "GET" || req.method === "DELETE"
      ? String(req.query.view || "")
      : "";
    const rawShift = req.method === "GET" || req.method === "DELETE"
      ? req.query.shift
      : req.body && req.body.shift;
    const shift = cleanShift(rawShift, base, view === "manager" || view === "history");
    if (!shift && view !== "manager" && view !== "history") {
      return res.status(400).json({ ok: false, error: "A valid shift is required for Base 98" });
    }

    const date = getEasternDate();
    const weekday = getEasternWeekday();
    const duties = db.collection("baseDutyItems");
    const checks = db.collection("baseDutyChecks");

    if (req.method === "GET") {
      if (view === "manager") {
        const items = await duties.find({ base }).sort({ shift: 1, order: 1, createdAt: 1 }).toArray();
        return res.status(200).json({ ok: true, base, duties: items });
      }

      if (view === "history") {
        const historyFilter = { base };
        if (shift && shift !== "ALL") {
          historyFilter.$or = [{ shift }, { shift: { $exists: false } }];
        }
        const history = await checks.find(historyFilter)
          .sort({ checkDate: -1, submittedAt: -1, checkedAt: -1 })
          .limit(100)
          .toArray();
        return res.status(200).json({ ok: true, base, history });
      }

      const dutyFilter = buildDutyFilter(base, shift, weekday);
      const username = String(req.query.username || "").trim().toLowerCase();
      const checkedBy = String(req.query.checkedBy || "").trim();
      const [items, check] = await Promise.all([
        duties.find(dutyFilter).sort({ order: 1, createdAt: 1 }).toArray(),
        findLatestCheck(checks, { base, checkDate: date, shift, username })
          .then(existing => existing || findLatestCheck(checks, { base, checkDate: date, shift, checkedBy }))
          .then(existing => existing || (base === "93" && shift !== "GENERAL"
            ? findLatestCheck(checks, { base, checkDate: date, shift: "GENERAL", checkedBy })
            : null))
      ]);

      return res.status(200).json({
        ok: true,
        base,
        shift,
        date,
        weekday,
        duties: items,
        completedDutyIds: check ? check.completedDutyIds || [] : [],
        checkedBy: check ? check.checkedBy || "" : "",
        checkedAt: check ? check.submittedAt || check.checkedAt || null : null,
        notes: check ? check.notes || "" : ""
      });
    }

    if (req.method === "POST") {
      const body = req.body || {};

      if (body.action === "add-duty") {
        const title = String(body.title || body.name || "").trim();
        if (!title || title.length > 200) {
          return res.status(400).json({ ok: false, error: "Duty title must be 1 to 200 characters" });
        }

        const order = parseOptionalOrder(body.order);
        if (Number.isNaN(order)) {
          return res.status(400).json({ ok: false, error: "Sort order must be a positive whole number" });
        }
        const now = new Date();
        const duty = {
          base,
          shift,
          title,
          name: title,
          description: String(body.description || "").trim().slice(0, 2000),
          category: String(body.category || "Misc").trim().slice(0, 80),
          days: normalizeDays(body.days),
          required: body.required !== false,
          active: body.active !== false,
          createdAt: now,
          updatedAt: now
        };
        if (order !== null) duty.order = order;
        const result = await duties.insertOne(duty);
        return res.status(201).json({ ok: true, id: result.insertedId });
      }

      if (body.action === "update-duty") {
        const id = String(body.id || "").trim();
        const title = String(body.title || body.name || "").trim();
        if (!ObjectId.isValid(id) || !title || title.length > 200) {
          return res.status(400).json({ ok: false, error: "A valid duty id and title are required" });
        }

        const update = {
          title,
          name: title,
          description: String(body.description || "").trim().slice(0, 2000),
          category: String(body.category || "Misc").trim().slice(0, 80),
          shift,
          days: normalizeDays(body.days),
          required: body.required !== false,
          active: body.active !== false,
          updatedAt: new Date()
        };
        const updateOperation = { $set: update };
        if (body.order !== undefined) {
          const order = parseOptionalOrder(body.order);
          if (Number.isNaN(order)) {
            return res.status(400).json({ ok: false, error: "Sort order must be a positive whole number" });
          }
          if (order === null) updateOperation.$unset = { order: "" };
          else update.order = order;
        }
        await duties.updateOne({ _id: new ObjectId(id), base }, updateOperation);
        return res.status(200).json({ ok: true });
      }

      if (body.action === "save-check") {
        const dutyFilter = buildDutyFilter(base, shift, weekday);
        const items = await duties.find(dutyFilter).toArray();
        const validIds = new Set(items.map(item => String(item._id)));
        const completedDutyIds = Array.isArray(body.completedDutyIds)
          ? [...new Set(body.completedDutyIds.map(String).filter(id => validIds.has(id)))]
          : [];
        const completedSet = new Set(completedDutyIds);
        const missingRequired = items
          .filter(item => item.required !== false && !completedSet.has(String(item._id)))
          .map(item => item.title || item.name || "Duty");
        if (missingRequired.length) {
          return res.status(400).json({
            ok: false,
            error: "Complete all required duties before submitting.",
            missingRequired
          });
        }

        const checkedBy = String(body.checkedBy || "").trim().slice(0, 120);
        const username = String(body.username || checkedBy).trim().toLowerCase().slice(0, 120);
        if (!checkedBy || !username) {
          return res.status(400).json({ ok: false, error: "User information is required" });
        }
        const notes = String(body.notes || "").trim().slice(0, 2000);
        const now = new Date();

        const result = await checks.insertOne({
          base,
          checkDate: date,
          shift,
          username,
          notes,
          completedDutyIds,
          completedDutyNames: items
            .filter(item => completedSet.has(String(item._id)))
            .map(item => item.title || item.name || "Duty"),
          checkedBy,
          submittedAt: now,
          checkedAt: now,
          createdAt: now,
          updatedAt: now
        });
        return res.status(201).json({ ok: true, id: result.insertedId, date, shift, submittedAt: now });
      }

      return res.status(400).json({ ok: false, error: "Unknown action" });
    }

    if (req.method === "DELETE") {
      const id = String(req.query.id || "").trim();
      if (!ObjectId.isValid(id)) {
        return res.status(400).json({ ok: false, error: "A valid duty id is required" });
      }

      const deleteFilter = { _id: new ObjectId(id), base };
      if (view !== "manager") {
        deleteFilter.$or = [{ shift }, { shift: { $exists: false } }];
      }
      const result = await duties.deleteOne(deleteFilter);
      if (!result.deletedCount) {
        return res.status(404).json({ ok: false, error: "Duty was not found." });
      }
      return res.status(200).json({ ok: true, deletedCount: result.deletedCount });
    }

    return res.status(405).json({ ok: false, error: "Method not allowed" });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
};
