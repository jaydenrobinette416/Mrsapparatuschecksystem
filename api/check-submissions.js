const { MongoClient } = require("mongodb");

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

function getOperationalEasternDateString() {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23"
  }).formatToParts(new Date());

  const data = {};
  parts.forEach(part => {
    if (part.type !== "literal") data[part.type] = part.value;
  });

  const date = new Date(Date.UTC(Number(data.year), Number(data.month) - 1, Number(data.day)));
  const hour = Number(data.hour || 0);
  const minute = Number(data.minute || 0);

  // Apparatus check day resets at 06:30 Eastern.
  // Before 06:30, submissions still count for the previous check day.
  if (hour < 6 || (hour === 6 && minute < 30)) {
    date.setUTCDate(date.getUTCDate() - 1);
  }

  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, "0");
  const d = String(date.getUTCDate()).padStart(2, "0");

  return `${y}-${m}-${d}`;
}

function getEasternTimeString() {
  const now = new Date();

  return now.toLocaleTimeString("en-US", {
    timeZone: "America/New_York",
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit"
  });
}

function getSubmittedMileageValue(responses, itemNames) {
  const rows = Array.isArray(responses) ? responses : [];
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const response = rows[index] || {};
    const itemName = String(response.item || "").trim().toLowerCase();
    if (!itemNames.has(itemName)) continue;
    if (!/(^|,)\s*NUMBER\s*(,|$)/i.test(String(response.type || ""))) continue;

    const value = String(response.value || "");
    const match = value.match(/(?:^|\|\s*)Number\s*:\s*([\d,]+(?:\.\d+)?)/i) ||
      value.trim().match(/^([\d,]+(?:\.\d+)?)$/);
    if (!match) continue;

    const mileage = match[1].replace(/,/g, "");
    if (Number.isFinite(Number(mileage))) return mileage;
  }
  return "";
}

function getSubmittedUnitMileage(responses) {
  return getSubmittedMileageValue(responses, new Set(["miles", "mileage"]));
}

function getSubmittedServiceMileage(responses) {
  return getSubmittedMileageValue(responses, new Set(["service mileage"]));
}


module.exports = async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,DELETE,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }

  try {
    const db = await connectToDatabase();

    if (req.query.draft === "true") {

      if (req.method === "GET") {
        const draft = await db.collection("checkDrafts").findOne({
          username: String(req.query.username || "").trim(),
          unit: String(req.query.unit || "").trim()
        });

        return res.status(200).json({ ok:true, draft });
      }

      if (req.method === "POST") {
        const body = req.body || {};
        await db.collection("checkDrafts").updateOne(
          {
            username: String(body.username || "").trim(),
            unit: String(body.unit || "").trim()
          },
          {
            $set: {
              username: String(body.username || "").trim(),
              unit: String(body.unit || "").trim(),
              base: String(body.base || "").trim(),
              medicalBagTag: String(body.medicalBagTag || ""),
              data: body.data || [],
              updatedAt: new Date()
            }
          },
          { upsert:true }
        );

        return res.status(200).json({ ok:true });
      }

      if (req.method === "DELETE") {
        await db.collection("checkDrafts").deleteOne({
          username: String(req.query.username || "").trim(),
          unit: String(req.query.unit || "").trim()
        });

        return res.status(200).json({ ok:true });
      }
    }


    if (req.method === "GET") {
      const unit = req.query.unit;
      const base = req.query.base;

      if (!unit || !base) {
        return res.status(400).json({
          ok: false,
          error: "Missing unit or base"
        });
      }

      const today = getOperationalEasternDateString();

      const existing = await db.collection("checkSubmissions").findOne({
        unit: String(unit).trim(),
        base: String(base).trim(),
        checkDate: today,
        resetForToday: { $ne: true }
      });

      return res.status(200).json({
        ok: true,
        checked: existing ? true : false,
        checkedBy: existing ? existing.checkedBy || "" : "",
        checkedDate: existing ? existing.checkDate || "" : "",
        checkedTime: existing ? existing.checkTime || "" : "",
        status: existing ? existing.status || "" : "",
        signature: existing ? existing.signature || "" : "",
        signatureName: existing ? existing.signatureName || "" : "",
        responses: existing ? existing.responses || [] : []
      });
    }

    if (req.method === "POST") {
      const body = req.body || {};
      const now = new Date();

      const submission = {
        unit: String(body.unit || "").trim(),
        base: String(body.base || "").trim(),
        checkedBy: String(body.checkedBy || "").trim(),
        status: String(body.status || "COMPLETE").trim(),
        checkDate: getOperationalEasternDateString(),
        checkTime: getEasternTimeString(),
        signature: body.signature || "",
        signatureName: String(body.signatureName || body.checkedBy || "").trim(),
        medicalBagTag: String(body.medicalBagTag || "").trim().toUpperCase(),
        responses: Array.isArray(body.responses) ? body.responses : [],
        createdAt: now
      };

      if (!submission.unit || !submission.base) {
        return res.status(400).json({
          ok: false,
          error: "Missing unit or base"
        });
      }

      const existing = await db.collection("checkSubmissions").findOne({
        unit: submission.unit,
        base: submission.base,
        checkDate: submission.checkDate,
        resetForToday: { $ne: true }
      });

      const allowDuplicate =
        body.allowDuplicate === true ||
        String(body.allowDuplicate || "").toLowerCase() === "true";

      if (existing && !allowDuplicate) {
        return res.status(409).json({
          ok: false,
          error: "Unit already checked for this check day"
        });
      }

      const result = await db
        .collection("checkSubmissions")
        .insertOne(submission);

      const draftUsername = String(body.username || "").trim();
      if (draftUsername) {
        try {
          await db.collection("checkDrafts").deleteOne({
            username: draftUsername,
            unit: submission.unit
          });
        } catch (error) {
          console.error("Submitted check draft cleanup failed:", error);
        }
      }

      const submittedMileage = getSubmittedUnitMileage(submission.responses);
      const submittedServiceMileage = getSubmittedServiceMileage(submission.responses);
      let mileageSyncError = "";
      if (submittedMileage || submittedServiceMileage) {
        try {
          const unitInfo = db.collection("unitInfo");
          const unitInfoUpdate = {
            updatedAt: now
          };
          if (submittedMileage) unitInfoUpdate.mileage = submittedMileage;
          if (submittedServiceMileage) unitInfoUpdate.serviceMileage = submittedServiceMileage;
          const updatedUnitInfo = await unitInfo.updateMany(
            { unit: submission.unit },
            { $set: unitInfoUpdate }
          );

          if (!updatedUnitInfo.matchedCount) {
            await unitInfo.insertOne({
              unit: submission.unit,
              ...unitInfoUpdate,
              createdAt: now
            });
          }

          if (submittedMileage) {
            await db.collection("serviceSchedule").updateMany(
              { unit: submission.unit, type: /^MILES$/i },
              {
                $set: {
                  currentValue: submittedMileage,
                  updatedAt: now
                }
              }
            );
          }
        } catch (error) {
          console.error("Mileage sync failed after apparatus check submission:", error);
          mileageSyncError = "Unit mileage could not be synced automatically.";
        }
      }

      if (submission.medicalBagTag) {
        await db.collection("apparatus").updateOne(
          { unit: submission.unit },
          {
            $set: {
              currentMedicalBagTag: submission.medicalBagTag,
              updatedAt: now
            }
          }
        );

        await db.collection("medicalBags").updateOne(
          { tag: submission.medicalBagTag },
          {
            $set: {
              tag: submission.medicalBagTag,
              currentUnit: submission.unit,
              active: true,
              updatedAt: now
            },
            $setOnInsert: {
              createdAt: now
            }
          },
          { upsert: true }
        );

        await db.collection("bagAssignments").insertOne({
          unit: submission.unit,
          base: submission.base,
          bagTag: submission.medicalBagTag,
          updatedBy: submission.checkedBy,
          source: "checkoff",
          createdAt: now
        });
      }

      return res.status(201).json({
        ok: true,
        id: result.insertedId,
        checkDate: submission.checkDate,
        checkTime: submission.checkTime,
        mileageUpdated: Boolean(submittedMileage) && !mileageSyncError,
        serviceMileageUpdated: Boolean(submittedServiceMileage) && !mileageSyncError,
        mileageSyncError
      });
    }


    if (req.method === "DELETE") {
      const unit = String(req.query.unit || "").trim();
      const base = String(req.query.base || "").trim();

      if (!unit || !base) {
        return res.status(400).json({
          ok: false,
          error: "Missing unit or base"
        });
      }

      const checkDate = getOperationalEasternDateString();

      const result = await db.collection("checkSubmissions").updateMany(
        {
          unit,
          base,
          checkDate,
          resetForToday: { $ne: true }
        },
        {
          $set: {
            resetForToday: true,
            resetAt: new Date(),
            resetReason: "Admin reset for recheck"
          }
        }
      );

      return res.status(200).json({
        ok: true,
        resetCount: result.modifiedCount || 0,
        message: "Today check reset without deleting recent check record"
      });
    }

    return res.status(405).json({
      ok: false,
      error: "Method not allowed"
    });

  } catch (err) {
    return res.status(500).json({
      ok: false,
      error: err.message
    });
  }
};
