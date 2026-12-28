const express = require("express");
const path = require("node:path");
const { timingSafeEqual } = require("node:crypto");

const app = express();

const PORT = process.env.PORT || 3000;

app.disable("x-powered-by");

app.use(express.json({
    limit: "32kb"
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
// METER PARAMETERS (supports both ILMS & CCMS key names)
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

const meterAliases = {

    voltage: ["voltage", "voltage_v", "r_voltage"],
    current: ["current", "current_a", "r_current"],
    kW: ["kW", "kw", "r_kw"],
    pf: ["pf", "r_pf"],
    freq: ["freq", "frequency", "r_frequency"],
    kWh: ["kWh", "kwh", "r_kwh"],
    kVAh: ["kVAh", "kvah", "r_kvah"],
    kVA: ["kVA", "kva", "r_kva"]

};

// =======================================
// GPS PARAMETERS
// =======================================

const gpsNumericFields = [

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

function toFiniteNumber(value) {

    if (typeof value === "number") {
        return Number.isFinite(value) ? value : null;
    }

    if (typeof value === "string" && value.trim() !== "") {
        const n = Number(value);
        return Number.isFinite(n) ? n : null;
    }

    return null;
}

function pickNumber(data, keys) {

    for (const key of keys) {
        if (Object.hasOwn(data, key)) {
            const n = toFiniteNumber(data[key]);
            if (n !== null) {
                return n;
            }
        }
    }

    return null;
}

// =======================================
// STORAGE
// =======================================

const history = [];

const MAX_HISTORY = 500;

const consoleLogs = [];

const MAX_LOGS = 200;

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

        const lat = pickNumber(data, ["latitude", "latt"]);
        const lon = pickNumber(data, ["longitude", "long"]);

        if (data.valid && (

            lat === null ||

            lon === null ||

            Math.abs(lat) > 90 ||

            Math.abs(lon) > 180

        )) {

            return res.status(400).json({

                error: "Invalid GPS coordinates"

            });
        }

        const rawSunrise = data.sunrise ?? data.sun_rise_time;
        const rawSunset = data.sunset ?? data.sun_set_time;

        const deviceId =

            typeof data.device_id === "string" &&
            data.device_id.trim() !== ""

            ? data.device_id.trim().slice(0, 32)

            : "ESP32_001";

        const row = {

            device_id: deviceId,

            firmware:

                data.firmware === "ILMS-MON-1"

                ? "ILMS-MON-1"

                : typeof data.device_id === "string"

                ? "CCMS-1P2W"

                : "Legacy firmware",

            valid: data.valid,

            latitude:

                data.valid ? lat : null,

            longitude:

                data.valid ? lon : null,

            gps_communication:

                typeof data.gps_communication === "boolean"

                ? data.gps_communication

                : typeof data.gps_locked_once === "boolean"

                ? data.gps_locked_once

                : data.valid,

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

                typeof rawSunrise === "string" &&
                /^\d\d:\d\d$/.test(rawSunrise)

                ? rawSunrise

                : "--:--",

            sunset:

                typeof rawSunset === "string" &&
                /^\d\d:\d\d$/.test(rawSunset)

                ? rawSunset

                : "--:--",

            // Extra CCMS fields
            relay_on:

                typeof data.on_off === "boolean"

                ? data.on_off

                : null,

            fault_code:

                Number.isInteger(data.fault_code)

                ? data.fault_code

                : null,

            mode:

                typeof data.mode === "string"

                ? data.mode

                : null,

            nsl:

                data.nsl !== undefined

                ? String(data.nsl)

                : null,

            nwsl:

                data.nwsl !== undefined

                ? String(data.nwsl)

                : null,

            no_lights_on:

                toFiniteNumber(data.no_lights_on ?? data.no_light_on),

            power_source:

                typeof data.power_source === "string"

                ? data.power_source

                : null,

            device_time:

                typeof data.time === "string"

                ? data.time

                : null,

            updatedAt: new Date().toISOString()

        };

        // Store meter readings (accepts both old ILMS and CCMS names)

        for (const field of meterFields) {

            row[field] = pickNumber(data, meterAliases[field]);
        }

        // Store GPS numeric readings

        for (const field of gpsNumericFields) {

            row[field] = toFiniteNumber(data[field]);
        }

        // Modbus communication status

        const successful = meterFields.filter(

            key => row[key] !== null

        ).length;

        const hasMeterKeys = meterFields.some(

            key => meterAliases[key].some(alias => Object.hasOwn(data, alias))

        );

        const polling =

            hasMeterKeys ||

            Boolean(data.modbus) ||

            typeof data.modbus_online === "boolean";

        row.registers_received =

            polling ? successful : null;

        row.modbus_online =

            typeof data.modbus_online === "boolean"

            ? data.modbus_online

            : null;

        if (data.modbus_online === false) {

            row.modbus = "NO VALID REPLY";

        } else if (!polling) {

            row.modbus = "GPS ONLY";

        } else if (successful === 8) {

            row.modbus = "OK";

        } else if (successful > 0) {

            row.modbus = "PARTIAL";

        } else {

            row.modbus = "NO VALID REPLY";
        }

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

            "| V:", row.voltage,

            "| I:", row.current,

            "| kW:", row.kW,

            "| kWh:", row.kWh,

            "| PF:", row.pf,

            "| FREQ:", row.freq,

            "| LOAD:", row.load_band,

            "| RELAY:", row.relay_on,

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
// OPTIONAL: CONSOLE LOGS ENDPOINT
// =======================================

app.post(

    ["/monitor/logs", "/api/logs"],

    device,

    (req, res) => {

        const entry = {

            device_id:

                typeof req.body?.device_id === "string"

                ? req.body.device_id.trim().slice(0, 32)

                : "ESP32_001",

            time:

                typeof req.body?.time === "string"

                ? req.body.time

                : new Date().toISOString(),

            logs:

                typeof req.body?.logs === "string"

                ? req.body.logs.slice(0, 16000)

                : "",

            receivedAt: new Date().toISOString()

        };

        consoleLogs.unshift(entry);

        if (consoleLogs.length > MAX_LOGS) {

            consoleLogs.pop();
        }

        res.status(200).json({ success: true });
    }
);

app.get(

    ["/monitor/logs", "/api/logs"],

    viewer,

    (req, res) => {

        res.json(consoleLogs);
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

                kW: null,

                pf: null,

                freq: null,

                kWh: null,

                kVAh: null,

                kVA: null,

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
