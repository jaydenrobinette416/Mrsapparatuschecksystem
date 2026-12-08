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

function getCheckMileageValue(responses, acceptedNames) {
  const rows = Array.isArray(responses) ? responses : [];
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const response = rows[index] || {};
    const name = String(response.item || "").trim().toLowerCase();
    if (!acceptedNames.has(name)) continue;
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

module.exports = async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,PATCH,DELETE,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") return res.status(200).end();

  try {
    const db = await connectToDatabase();
    const collection = db.collection("unitInfo");

    if (req.method === "GET") {
      const unit = req.query.unit;

      const filter = unit
        ? { unit: String(unit).trim() }
        : {};

      const data = await collection
        .find(filter)
        .sort({ unit: 1 })
        .toArray();

      const unitNames = [...new Set(data.map(info => String(info.unit || "").trim()).filter(Boolean))];
      const latestChecks = unitNames.length
        ? await db.collection("checkSubmissions").aggregate([
            { $match: { unit: { $in: unitNames } } },
            { $sort: { createdAt: -1 } },
            {
              $group: {
                _id: "$unit",
                createdAt: { $first: "$createdAt" },
                responses: { $first: "$responses" }
              }
            }
          ]).toArray()
        : [];
      const mileageServices = unitNames.length
        ? await db.collection("serviceSchedule").find({
            unit: { $in: unitNames },
            type: /^MILES$/i,
            active: { $ne: false }
          }).project({
            unit: 1,
            serviceItem: 1,
            currentValue: 1,
            dueAt: 1
          }).sort({ unit: 1, serviceItem: 1 }).toArray()
        : [];
      const checksByUnit = new Map(latestChecks.map(check => [String(check._id), check]));
      const servicesByUnit = new Map();
      mileageServices.forEach(service => {
        const key = String(service.unit || "");
        if (!servicesByUnit.has(key)) servicesByUnit.set(key, []);
        servicesByUnit.get(key).push(service);
      });
      const enrichedData = data.map(info => {
        const latestCheck = checksByUnit.get(String(info.unit || ""));
        const serviceItems = servicesByUnit.get(String(info.unit || "")) || [];
        if (!latestCheck) return { ...info, serviceItems };

        const checkTime = new Date(latestCheck.createdAt || 0).getTime();
        const infoTime = new Date(info.updatedAt || info.createdAt || 0).getTime();
        const checkIsNewer = !infoTime || checkTime >= infoTime;
        const mileageFromCheck = getCheckMileageValue(latestCheck.responses, new Set(["miles", "mileage"]));
        const serviceMileageFromCheck = getCheckMileageValue(latestCheck.responses, new Set(["service mileage"]));

        return {
          ...info,
          mileage: checkIsNewer && mileageFromCheck ? mileageFromCheck : info.mileage || mileageFromCheck || "",
          serviceMileage: checkIsNewer && serviceMileageFromCheck
            ? serviceMileageFromCheck
            : info.serviceMileage || serviceMileageFromCheck || "",
          serviceItems
        };
      });

      return res.status(200).json({
        ok: true,
        count: enrichedData.length,
        unitInfo: enrichedData
      });
    }

    if (req.method === "POST") {
      const body = req.body || {};

      const doc = {
        unit: String(body.unit || "").trim(),
        vin: String(body.vin || "").trim(),
        tag: String(body.tag || "").trim(),
        mileage: String(body.mileage || "").trim(),
        serviceMileage: String(body.serviceMileage || "").trim(),
        radioId: String(body.radioId || "").trim(),
        fuelType: String(body.fuelType || "").trim(),
        insuranceExp: String(body.insuranceExp || "").trim(),
        registrationExp: String(body.registrationExp || "").trim(),
        notes: String(body.notes || "").trim(),
        createdAt: new Date(),
        updatedAt: new Date(),
        year: String(body.year || "").trim(),
        make: String(body.make || "").trim(),
        model: String(body.model || "").trim(),
        oilType: String(body.oilType || "").trim(),
        tireSize: String(body.tireSize || "").trim(),
      };

      if (!doc.unit) {
        return res.status(400).json({
          ok: false,
          error: "Unit is required"
        });
      }

      const result = await collection.insertOne(doc);

      return res.status(201).json({
        ok: true,
        id: result.insertedId
      });
    }

    if (req.method === "PATCH") {
      const body = req.body || {};

      if (!body.id) {
        return res.status(400).json({
          ok: false,
          error: "Missing id"
        });
      }

      const update = {
        updatedAt: new Date()
      };

      [
  "unit",
  "year",
  "make",
  "model",
  "vin",
  "tag",
  "mileage",
  "serviceMileage",
  "radioId",
  "fuelType",
  "oilType",
  "tireSize",
  "insuranceExp",
  "registrationExp",
  "notes"
].forEach(field => {
        if (body[field] !== undefined) {
          update[field] = String(body[field] || "").trim();
        }
      });

      await collection.updateOne(
        { _id: new ObjectId(body.id) },
        { $set: update }
      );

      return res.status(200).json({
        ok: true
      });
    }

if (req.method === "DELETE") {
  const id = req.query.id;

  if (!id) {
    return res.status(400).json({
      ok: false,
      error: "Missing id"
    });
  }

  await collection.deleteOne({
    _id: new ObjectId(id)
  });

  return res.status(200).json({
    ok: true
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
