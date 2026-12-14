const express = require("express");
const path = require("node:path");
const { timingSafeEqual } = require("node:crypto");

const app = express();

const PORT = process.env.PORT || 3000;

app.disable("x-powered-by");

app.use(express.json({
    limit: "8kb"
}));

app.use((req, res, next) => {

    res.set("Cache-Control", "private, no-store");

    res.set("X-Frame-Options", "DENY");

    next();
});

// =======================================
// AUTHENTICATION
// =======================================

const deviceKeys = [

    process.env.METER_KEY,

    process.env.API_SECRET

].filter(Boolean);

const password = process.env.VIEW_PASSWORD;

function same(a, b) {

    const x = Buffer.from(a || "");

    const y = Buffer.from(b || "");

    return x.length === y.length &&
           timingSafeEqual(x, y);
}

function device(req, res, next) {

    if (!deviceKeys.length) {

        return res.status(503).json({

            error: "METER_KEY missing"

        });
    }

    if (!deviceKeys.some(key =>

        same(req.get("x-api-key"), key)

    )) {

        return res.status(401).json({

            error: "Invalid API key"

        });
    }

    next();
}

function viewer(req, res, next) {

    if (!password) {

        return res.status(503).send(

            "Set VIEW_PASSWORD in Render"

        );
    }

    const expected =

        "Basic " +

        Buffer.from(

            "admin:" + password

        ).toString("base64");

    if (!same(

        req.get("authorization"),

        expected

    )) {

        return res

            .set(

                "WWW-Authenticate",

                'Basic realm="ILMS Dashboard"'

            )

            .status(401)

            .send("Login required");
    }

    next();
}

// =======================================
// METER PARAMETERS
// =======================================

const meterFields = [

    "voltage",
    "current",
    "kW",
    "pf",
    "freq",
    "kWh",
    "kVAh",
    "kVA"

];

// =======================================
// GPS PARAMETERS
// =======================================

const numericFields = [

    ...meterFields,

    "satellites",
    "satellites_visible",
    "average_signal",
    "strongest_signal",
    "hdop",
    "altitude",
    "speed",
    "wifi_rssi",
    "gps_characters",
    "valid_nmea",
    "bad_nmea",
    "uptime_seconds"

];

// =======================================
// STORAGE
// =======================================

const history = [];

const MAX_HISTORY = 500;

const LOAD_THRESHOLD = 0.50;

let command = {

    id: 0,

    action: "NONE"

};

// =======================================
// RECEIVE ESP32 DATA
// =======================================

app.post(

    ["/monitor/upload", "/api/gps"],

    device,

    (req, res) => {

        const data = req.body;

        if (!data ||
            typeof data.valid !== "boolean") {

            return res.status(400).json({

                error: "Invalid device data"

            });
        }

        if (data.valid && (

            !Number.isFinite(data.latitude) ||

            !Number.isFinite(data.longitude) ||

            Math.abs(data.latitude) > 90 ||

            Math.abs(data.longitude) > 180

        )) {

            return res.status(400).json({

                error: "Invalid GPS coordinates"

            });
        }

        const row = {

            device_id: "ESP32_001",

            firmware:

                data.firmware === "ILMS-MON-1"

                ? "ILMS-MON-1"

                : "Legacy firmware",

            valid: data.valid,

            latitude:

                data.valid ? data.latitude : null,

            longitude:

                data.valid ? data.longitude : null,

            gps_communication:

                typeof data.gps_communication === "boolean"

                ? data.gps_communication

                : null,

            signal_quality:

                [

                    "EXCELLENT",
                    "GOOD",
                    "MODERATE",
                    "WEAK"

                ].includes(data.signal_quality)

                ? data.signal_quality

                : "UNAVAILABLE",

            sunrise:

                /^\d\d:\d\d$/.test(data.sunrise)

                ? data.sunrise

                : "--:--",

            sunset:

                /^\d\d:\d\d$/.test(data.sunset)

                ? data.sunset

                : "--:--",

            updatedAt: new Date().toISOString()

        };

        // Store numeric readings

        for (const field of numericFields) {

            row[field] =

                Number.isFinite(data[field])

                ? data[field]

                : null;
        }

        // Modbus communication status

        const successful = meterFields.filter(

            key => row[key] !== null

        ).length;

        const polling = meterFields.some(

            key => Object.hasOwn(data, key)

        ) || Boolean(data.modbus);

        row.registers_received =

            polling ? successful : null;

        row.modbus =

            !polling

            ? "GPS ONLY"

            : successful === 8

            ? "OK"

            : successful > 0

            ? "PARTIAL"

            : "NO VALID REPLY";

        // ===================================
        // CURRENT AND LOAD CONDITION
        // ===================================

        row.load_threshold = LOAD_THRESHOLD;

        if (row.current === null ||
            row.current < 0) {

            row.load_band = "UNKNOWN";

        } else if (row.current >= LOAD_THRESHOLD) {

            row.load_band = "AT_OR_ABOVE";

        } else {

            row.load_band = "BELOW";
        }

        // Physical latch feedback not available

        row.latch_feedback = null;

        row.latch_status = "UNVERIFIED";

        // Store history

        history.unshift(row);

        if (history.length > MAX_HISTORY) {

            history.pop();
        }

        console.log(

            "DEVICE:", row.device_id,

            "| MODBUS:", row.modbus,

            "| VOLTAGE:", row.voltage,

            "| CURRENT:", row.current,

            "| LOAD:", row.load_band,

            "| GPS:", row.valid

        );

        res.status(200).json({

            success: true,

            message: "ILMS data received",

            updatedAt: row.updatedAt

        });
    }
);

// =======================================
// LATEST READINGS
// =======================================

app.get(

    ["/monitor/latest", "/api/latest"],

    viewer,

    (req, res) => {

        res.json(

            history[0] || {

                valid: false,

                latitude: null,

                longitude: null,

                current: null,

                voltage: null,

                updatedAt: null,

                load_band: "UNKNOWN",

                latch_status: "UNVERIFIED"

            }
        );
    }
);

// =======================================
// HISTORY
// =======================================

app.get(

    "/monitor/history",

    viewer,

    (req, res) => {

        res.json(history);
    }
);

// =======================================
// LEGACY LED COMMAND ENDPOINT
// =======================================

app.get(

    "/api/command",

    device,

    (req, res) => {

        res.json(command);
    }
);

app.post(

    "/api/command",

    device,

    (req, res) => {

        const action = req.body?.action;

        if (![

            "LED_ON",

            "LED_OFF"

        ].includes(action)) {

            return res.status(400).json({

                error: "Invalid command"

            });
        }

        command = {

            id: command.id + 1,

            action

        };

        res.json({

            success: true,

            command

        });
    }
);

// =======================================
// SERVER HEALTH
// =======================================

app.get("/api/health", (req, res) => {

    res.json({

        status: "Server running",

        version: "ILMS-MON-1",

        monitor: true,

        uploadConfigured: Boolean(deviceKeys.length),

        viewerConfigured: Boolean(password)

    });
});

// =======================================
// WEBSITE
// =======================================

app.get(

    [

        "/",

        "/monitor",

        "/monitor.html",

        "/gps",

        "/gps.html",

        "/index.html"

    ],

    viewer,

    (req, res) => {

        res.sendFile(

            path.join(

                __dirname,

                "public",

                "index.html"

            )
        );
    }
);

// =======================================
// START SERVER
// =======================================

app.listen(PORT, "0.0.0.0", () => {

    console.log("ILMS monitoring server running");

    console.log("Port:", PORT);

});
