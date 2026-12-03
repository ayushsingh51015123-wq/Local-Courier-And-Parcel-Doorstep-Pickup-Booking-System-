/* ParcelPilot - script2.js
   Plain JavaScript (no libraries). Read it top to bottom:
   1. Helpers        4. Rate calculator
   2. Storage        5. Pickup booking
   3. PIN code API   6. Label  7. Tracking  8. History  9. Page setup
*/
(() => {
  "use strict";

  /* ===== 1. HELPERS ================================================== */
  const $ = id => document.getElementById(id);                       // short for getElementById
  const money = n => "₹" + Number(n).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const isPin = v => /^[1-9][0-9]{5}$/.test(v);                      // Indian PIN: 6 digits, can't start with 0
  const isPhone = v => /^[6-9][0-9]{9}$/.test(v);                    // Indian mobile: 10 digits starting 6-9
  const nowText = () => new Date().toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" });
  const val = id => $(id).value.trim();
  const orText = (v, fallback) => (v && v.trim() ? v.trim() : fallback);

  // Small popup message at the bottom-right
  function toast(msg) {
    const t = $("toast");
    t.textContent = msg;
    t.classList.add("show");
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => t.classList.remove("show"), 2800);
  }

  // Show a red/green hint under an input
  function setHint(id, text, type) {
    const el = $(id);
    el.textContent = text;
    el.className = "hint" + (type ? " " + type : "");
  }

  // Mark input invalid (red border) and return false so we can write: if(!check(...)) return
  function check(condition, inputId, message) {
    $(inputId).classList.toggle("invalid", !condition);
    if (!condition) toast(message);
    return condition;
  }

  // Wait until the user stops typing before calling fn (avoids an API call on every key)
  function debounce(fn, ms = 500) {
    let timer;
    return (...args) => { clearTimeout(timer); timer = setTimeout(() => fn(...args), ms); };
  }

  /* ===== 2. STORAGE (localStorage = data kept in the browser) ======== */
  function load(key) {
    try { const d = JSON.parse(localStorage.getItem(key) || "[]"); return Array.isArray(d) ? d : []; }
    catch (e) { return []; }
  }
  function save(key, data) {
    try { localStorage.setItem(key, JSON.stringify(data)); } catch (e) { /* storage full/blocked: ignore */ }
  }
  let history  = load("parcelPilotHistory");   // quotes + pickups shown in "Recent activity"
  let bookings = load("parcelPilotBookings");  // full booking records used by tracking

  /* ===== 3. PIN CODE API ============================================== */
  // API 1: India Post (api.postalpincode.in) -> gives city/district and state for a PIN.
  // API 2: OpenStreetMap Nominatim            -> gives latitude/longitude for a PIN.
  // Results are cached in memory so the same PIN is never fetched twice.
  const pinCache = {};

  async function fetchJSON(url) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);        // give up after 8 seconds
    try {
      const res = await fetch(url, { signal: controller.signal });
      if (!res.ok) throw new Error("HTTP " + res.status);
      return await res.json();
    } finally { clearTimeout(timer); }
  }

  // Returns { pin, city, state, lat, lon } or throws an Error with a user-friendly message
  async function lookupPin(pin) {
    if (pinCache[pin]) return pinCache[pin];
    if (!isPin(pin)) throw new Error("Enter a valid 6-digit pincode");

    // Step 1: city + state
    const postal = await fetchJSON("https://api.postalpincode.in/pincode/" + pin);
    const info = postal[0];
    if (!info || info.Status !== "Success" || !info.PostOffice || !info.PostOffice.length) {
      throw new Error("Pincode not found");
    }
    const office = info.PostOffice[0];
    const result = { pin, city: office.District, state: office.State, lat: null, lon: null };

    // Step 2: coordinates (optional - if this fails we still keep city/state)
    try {
      const geo = await fetchJSON(
        "https://nominatim.openstreetmap.org/search?format=json&limit=1&countrycodes=in&postalcode=" + pin);
      if (geo.length) { result.lat = Number(geo[0].lat); result.lon = Number(geo[0].lon); }
    } catch (e) { /* fall back to the pincode-prefix estimate below */ }

    pinCache[pin] = result;
    return result;
  }

  // Check a PIN input, show a hint, and (optionally) auto-fill a city box
  async function verifyPinInput(inputId, hintId, cityId) {
    const pin = val(inputId);
    if (pin.length < 6) { setHint(hintId, cityId ? "City is filled in automatically" : "", ""); return null; }
    if (!isPin(pin)) { setHint(hintId, "Invalid pincode", "bad"); return null; }
    setHint(hintId, "Checking pincode…", "");
    try {
      const data = await lookupPin(pin);
      if (val(inputId) !== pin) return null;                         // user changed it while we waited
      setHint(hintId, `✓ ${data.city}, ${data.state}`, "ok");
      if (cityId) $(cityId).value = data.city;
      return data;
    } catch (e) {
      setHint(hintId, e.name === "AbortError" || e.message.startsWith("Failed")
        ? "Could not reach pincode service" : e.message, "bad");
      return null;
    }
  }

  /* ===== 4. RATE CALCULATOR ========================================== */
  let quote = { total: 49, base: 40, weightCharge: 9, distance: 0, speed: 0, weight: 500,
                speedName: "Standard Surface", origin: "144001", destination: "", city: "", km: 0 };

  // Haversine formula: straight-line distance (km) between two latitude/longitude points
  function haversineKm(a, b) {
    const rad = d => d * Math.PI / 180;
    const dLat = rad(b.lat - a.lat), dLon = rad(b.lon - a.lon);
    const x = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
    return 6371 * 2 * Math.atan2(Math.sqrt(x), Math.sqrt(1 - x));
  }

  // Fallback if coordinates are missing: Indian PINs are zone-based, so a bigger gap in the
  // first 3 digits roughly means a longer distance.
  function prefixDistanceKm(a, b) {
    if (a === b) return 0;
    return Math.min(2500, Math.max(10, Math.abs(Number(a.slice(0, 3)) - Number(b.slice(0, 3))) * 15));
  }

  async function getDistanceKm(originPin, destPin) {
    if (originPin === destPin) return 0;
    const [from, to] = await Promise.all([lookupPin(originPin), lookupPin(destPin)]);
    if (from.lat !== null && to.lat !== null) return haversineKm(from, to);
    return prefixDistanceKm(originPin, destPin);
  }

  // Pricing rules (easy to explain):
  //   base charge   : Surface ₹40 , Express ₹65
  //   weight charge : every extra 500 g slab -> Surface ₹9 , Express ₹18
  //   distance      : every 250 km (rounded up) -> Surface ₹8 , Express ₹16
  //   speed charge  : Express only ₹35
  function computePrice(weightGrams, km, speed) {
    const express = speed === "express";
    const slabs = Math.ceil(weightGrams / 500);
    const base = express ? 65 : 40;
    const weightCharge = Math.max(0, slabs - 1) * (express ? 18 : 9);
    const distance = Math.ceil(km / 250) * (express ? 16 : 8);
    const speedCharge = express ? 35 : 0;
    return { base, weightCharge, distance, speed: speedCharge, total: base + weightCharge + distance + speedCharge };
  }

  async function calculate() {
    const origin = val("originPin"), destination = val("destPin");
    const raw = Number($("weight").value), unit = $("weightUnit").value;
    const grams = raw * (unit === "kg" ? 1000 : 1);
    const speed = document.querySelector('input[name="speed"]:checked').value;

    // 1. validate
    if (!check(isPin(origin), "originPin", "Enter a valid 6-digit pickup pincode")) return false;
    if (!check(isPin(destination), "destPin", "Enter a valid 6-digit destination pincode")) return false;
    if (!check(Number.isFinite(grams) && grams > 0, "weight", "Enter a weight above 0")) return false;
    if (!check(grams <= 50000, "weight", "Maximum weight for this demo is 50 kg")) return false;

    // 2. call the API (button disabled meanwhile)
    $("calcBtn").disabled = true;
    try {
      const [from, to] = await Promise.all([lookupPin(origin), lookupPin(destination)]);
      if (!val("destCity")) $("destCity").value = to.city;
      const city = val("destCity") || to.city;
      const km = await getDistanceKm(origin, destination);

      // 3. calculate + show
      const p = computePrice(grams, km, speed);
      quote = { ...p, weight: grams, speedName: speed === "express" ? "Express Air" : "Standard Surface",
                origin, destination, city, km, fromCity: from.city };
      $("totalPrice").textContent = money(p.total);
      $("basePrice").textContent = money(p.base);
      $("weightPrice").textContent = money(p.weightCharge);
      $("distancePrice").textContent = money(p.distance);
      $("speedPrice").textContent = money(p.speed);
      $("rateCaption").textContent = `${grams.toLocaleString("en-IN")} g · ${quote.speedName} · ~${Math.round(km)} km · ${from.city} → ${to.city}`;
      $("labelService").textContent = speed === "express" ? "EXPRESS AIR" : "STANDARD SURFACE";
      $("labelWeight").value = grams >= 1000 ? grams / 1000 + " kg" : grams + " g";

      // 4. remember in history (keep only the latest quote)
      history = history.filter(h => h.type !== "quote");
      history.unshift({ type: "quote", title: `${city} · ${quote.speedName}`,
        detail: `${grams.toLocaleString("en-IN")} g · ${origin} → ${destination}`, amount: money(p.total), date: nowText() });
      saveHistory();
      updateLabel();
      return true;
    } catch (e) {
      toast(e.message.startsWith("Failed") || e.name === "AbortError"
        ? "Could not reach the pincode service. Check your internet." : e.message);
      return false;
    } finally { $("calcBtn").disabled = false; }
  }

  /* ===== 5. PICKUP BOOKING =========================================== */
  function makeBookingId() {
    let id;
    do { id = "PP" + Math.floor(100000 + Math.random() * 900000); }
    while (bookings.some(b => b.id === id));                         // make sure it is unique
    return id;
  }

  function validatePickup() {
    const today = $("pickupDate").min;
    return check(val("senderName").length >= 2, "senderName", "Enter the sender's name")
      && check(isPhone(val("senderPhone")), "senderPhone", "Enter a valid 10-digit sender mobile number")
      && check(val("senderAddress").length >= 8, "senderAddress", "Enter the full sender address")
      && check(isPin(val("senderPin")), "senderPin", "Enter a valid sender pincode")
      && check(val("pickupDate") >= today && val("pickupDate") !== "", "pickupDate", "Choose today or a future pickup date")
      && check(val("recipientName").length >= 2, "recipientName", "Enter the recipient's name")
      && check(isPhone(val("recipientPhone")), "recipientPhone", "Enter a valid 10-digit recipient mobile number")
      && check(val("recipientAddress").length >= 8, "recipientAddress", "Enter the full recipient address")
      && check(isPin(val("recipientPin")), "recipientPin", "Enter a valid recipient pincode")
      && check($("confirmDetails").checked, "confirmDetails", "Please confirm the details are correct");
  }

  async function submitPickup(e) {
    e.preventDefault();
    if (!validatePickup()) return;

    // The quote must match the pincodes typed in this form, so recalculate first
    $("originPin").value = val("senderPin");
    $("destPin").value = val("recipientPin");
    const box = $("pickupSuccess");
    box.className = "success show";
    box.textContent = "Verifying pincodes and creating your booking…";
    if (!(await calculate())) {
      box.className = "success error show";
      box.textContent = "Could not create the booking. Please check both pincodes and try again.";
      return;
    }

    const booking = {
      id: makeBookingId(), createdAt: Date.now(), status: 0,
      senderName: val("senderName"), senderPhone: val("senderPhone"), senderAddress: val("senderAddress"), senderPin: val("senderPin"),
      recipientName: val("recipientName"), recipientPhone: val("recipientPhone"), recipientAddress: val("recipientAddress"), recipientPin: val("recipientPin"),
      date: val("pickupDate"), slot: $("pickupSlot").value, parcelType: $("parcelType").value, notes: val("pickupNotes"),
      weight: quote.weight, speedName: quote.speedName, price: quote.total, fromCity: quote.fromCity, toCity: quote.city
    };
    bookings.unshift(booking);
    save("parcelPilotBookings", bookings);

    history.unshift({ type: "pickup", title: `Pickup ${booking.id} · ${booking.senderName}`,
      detail: `${booking.date} · ${booking.slot} · To ${booking.recipientName}`, amount: money(booking.price), date: nowText() });
    saveHistory();

    $("reference").value = booking.id;
    updateLabel();
    box.innerHTML = `✓ Pickup booked! Your booking ID is <strong>${booking.id}</strong> (${booking.fromCity} → ${booking.toCity}, ${money(booking.price)}).<br>Your label is ready below. <a href="#track" id="trackNow" style="text-decoration:underline;font-weight:700">Track this booking →</a>`;
    $("trackNow").addEventListener("click", () => { $("trackingId").value = booking.id; showTracking(booking.id); });
    toast("Pickup booked: " + booking.id);
    $("label").scrollIntoView({ behavior: "smooth" });
  }

  /* ===== 6. SHIPPING LABEL =========================================== */
  function updateLabel() {
    $("labelSender").textContent = orText($("senderName").value, "Sender name");
    $("labelRecipient").textContent = orText($("recipientName").value, "Recipient name");
    $("labelSenderAddress").textContent = orText($("senderAddress").value, "Sender address will appear here");
    $("labelRecipientAddress").textContent = orText($("recipientAddress").value, "Recipient address will appear here");
    $("labelSenderPhone").textContent = orText($("senderPhone").value, "Contact number");
    $("labelRecipientPhone").textContent = orText($("recipientPhone").value, "Contact number");
    $("labelFromPin").textContent = orText($("senderPin").value, quote.origin || "------");
    $("labelToPin").textContent = orText($("recipientPin").value, quote.destination || "------");
    $("labelRef").textContent = orText($("reference").value, "PP-DEMO-001");
    $("labelWeightPreview").textContent = orText($("labelWeight").value, "500 g");
  }

  function downloadLabel() {
    updateLabel();
    const t = id => $(id).textContent;
    const text = [
      "PARCELPILOT SHIPPING LABEL", `Reference: ${t("labelRef")}`, `Service: ${t("labelService")}`,
      `From pincode: ${t("labelFromPin")}`, `To pincode: ${t("labelToPin")}`, "",
      "SHIP TO", t("labelRecipient"), t("labelRecipientAddress"), t("labelRecipientPhone"), "",
      "SHIP FROM", t("labelSender"), t("labelSenderAddress"), t("labelSenderPhone"), "",
      `Weight: ${t("labelWeightPreview")}`, "DEMO LABEL — verify all details before shipping."
    ].join("\n");
    const url = URL.createObjectURL(new Blob([text], { type: "text/plain;charset=utf-8" }));
    const a = document.createElement("a");
    a.href = url; a.download = "parcelpilot-shipping-label.txt";
    document.body.append(a); a.click(); a.remove(); URL.revokeObjectURL(url);
    toast("Label text downloaded.");
  }

  /* ===== 7. TRACKING ================================================== */
  const STAGES = ["Pickup scheduled", "Picked up", "In transit", "Out for delivery", "Delivered"];

  // Demo only: status moves forward automatically with time (every 2 minutes) so it can be shown live.
  function currentStage(b) {
    return Math.min(STAGES.length - 1, Math.floor((Date.now() - b.createdAt) / 120000));
  }

  function showTracking(idInput) {
    const id = (idInput || val("trackingId")).toUpperCase();
    const box = $("trackResult");
    box.classList.add("show");
    if (!id) { box.innerHTML = '<div class="empty-state">Enter a booking ID first.</div>'; return; }
    const b = bookings.find(x => x.id === id);
    if (!b) { box.innerHTML = '<div class="empty-state">No booking found for this ID. Check it or create a pickup first.</div>'; return; }

    const stage = currentStage(b);
    const steps = STAGES.map((name, i) =>
      `<li class="${i <= stage ? "done" : ""} ${i === stage ? "current" : ""}"><i></i>${name}${i === stage ? "<small>Current status</small>" : ""}</li>`).join("");
    box.innerHTML = `
      <div class="track-head">
        <div><strong>${b.id}</strong><small>${b.fromCity} → ${b.toCity} · ${b.speedName}</small></div>
        <div><strong>${money(b.price)}</strong><small>${b.parcelType}, ${(b.weight / 1000).toFixed(2)} kg</small></div>
        <div><strong>Pickup: ${b.date}</strong><small>${b.slot}</small></div>
      </div>
      <ul class="timeline">${steps}</ul>
      <p class="hint">Sample status only (simulated over time); not a live courier update.</p>`;
  }

  /* ===== 8. HISTORY =================================================== */
  function saveHistory() { save("parcelPilotHistory", history.slice(0, 12)); renderHistory(); }

  function renderHistory() {
    const list = $("historyList");
    if (!history.length) { list.innerHTML = '<div class="empty-state">Your quotes and pickup requests will appear here.</div>'; return; }
    list.innerHTML = "";
    history.slice(0, 8).forEach(item => {
      // textContent (not innerHTML) so user-typed text can never inject HTML
      const row = document.createElement("div"); row.className = "history-item";
      const left = document.createElement("div");
      const title = document.createElement("strong"); title.textContent = item.title;
      const small = document.createElement("small"); small.textContent = `${item.detail} · ${item.date}`;
      left.append(title, small);
      const price = document.createElement("div"); price.className = "history-price"; price.textContent = item.amount;
      row.append(left, price); list.append(row);
    });
  }

  /* ===== 9. PAGE SETUP (events) ======================================= */
  function init() {
    // Dates: pickup can't be in the past (uses local date, not UTC)
    const d = new Date();
    $("pickupDate").min = new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
    $("year").textContent = d.getFullYear();

    // Only allow digits in number-like fields
    ["originPin", "destPin", "senderPin", "recipientPin", "senderPhone", "recipientPhone"].forEach(id =>
      $(id).addEventListener("input", () => { $(id).value = $(id).value.replace(/\D/g, ""); $(id).classList.remove("invalid"); }));

    // Rate form
    $("rateForm").addEventListener("submit", async e => { e.preventDefault(); if (await calculate()) toast("Shipping estimate updated."); });
    $("useQuote").addEventListener("click", async () => {
      if (!(await calculate())) return;
      $("senderPin").value = quote.origin; $("recipientPin").value = quote.destination;
      verifyPinInput("senderPin", "senderHint"); verifyPinInput("recipientPin", "recipientHint");
      updateLabel(); $("pickup").scrollIntoView({ behavior: "smooth" });
      toast("Quote details copied into pickup form.");
    });

    // Live pincode check (after typing stops)
    const checkOrigin = debounce(() => verifyPinInput("originPin", "originHint"));
    const checkDest = debounce(() => verifyPinInput("destPin", "destHint", "destCity"));
    const checkSender = debounce(() => verifyPinInput("senderPin", "senderHint"));
    const checkRecipient = debounce(() => verifyPinInput("recipientPin", "recipientHint"));
    $("originPin").addEventListener("input", () => { $("senderPin").value = $("originPin").value; checkOrigin(); updateLabel(); });
    $("destPin").addEventListener("input", () => { $("recipientPin").value = $("destPin").value; checkDest(); updateLabel(); });
    $("senderPin").addEventListener("input", checkSender);
    $("recipientPin").addEventListener("input", checkRecipient);

    // Recalculate automatically when speed/weight changes (only once a destination exists)
    const recalc = () => { if (isPin(val("destPin"))) calculate(); };
    $("weight").addEventListener("change", recalc);
    $("weightUnit").addEventListener("change", recalc);
    document.querySelectorAll('input[name="speed"]').forEach(r => r.addEventListener("change", recalc));

    // Pickup form + label
    $("pickupForm").addEventListener("submit", submitPickup);
    ["senderName", "recipientName", "senderAddress", "recipientAddress", "senderPhone", "recipientPhone",
     "senderPin", "recipientPin", "reference", "labelWeight"].forEach(id => $(id).addEventListener("input", updateLabel));
    ["senderName", "senderAddress", "recipientName", "recipientAddress", "pickupDate", "confirmDetails"].forEach(id =>
      $(id).addEventListener("input", () => $(id).classList.remove("invalid")));
    $("printLabel").addEventListener("click", () => { updateLabel(); window.print(); });
    $("downloadLabel").addEventListener("click", downloadLabel);

    // Tracking + history
    $("trackBtn").addEventListener("click", () => showTracking());
    $("trackingId").addEventListener("keydown", e => { if (e.key === "Enter") showTracking(); });
    $("clearHistory").addEventListener("click", () => {
      if (!history.length) { toast("History is already empty."); return; }
      history = []; saveHistory(); toast("Local history cleared.");
    });

    // Mobile menu
    $("menuToggle").addEventListener("click", () => {
      const open = $("nav").classList.toggle("open");
      $("menuToggle").setAttribute("aria-expanded", String(open));
    });
    $("nav").querySelectorAll("a").forEach(a => a.addEventListener("click", () => {
      $("nav").classList.remove("open"); $("menuToggle").setAttribute("aria-expanded", "false");
    }));

    renderHistory();
    updateLabel();
    // Start with an example quote (Jalandhar -> Mumbai) so the page never looks empty
    $("destPin").value = "400001"; $("recipientPin").value = "400001";
    verifyPinInput("originPin", "originHint");
    verifyPinInput("destPin", "destHint", "destCity").then(() => calculate());
  }

  init();
})();
