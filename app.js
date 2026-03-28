/**
 * Breakfast Card Check-in Application
 * Production-ready Firebase Firestore integration
 * Implements card management, validation, and check-in logic
 */

import {
  doc,
  getDoc,
  setDoc,
  updateDoc,
  addDoc,
  collection,
  query,
  where,
  getDocs,
  serverTimestamp,
  runTransaction,
  writeBatch,
  Timestamp
} from "https://www.gstatic.com/firebasejs/10.7.0/firebase-firestore.js";

// ============================================================================
// UTILITY FUNCTIONS
// ============================================================================

/**
 * Normalize card code input (trim and uppercase)
 */
export function normalizeCardCode(raw) {
  return String(raw || "").trim().toUpperCase();
}

/**
 * Normalize room number input (trim and uppercase)
 */
export function normalizeRoomNo(raw) {
  return String(raw || "").trim().toUpperCase();
}

/**
 * Build document ID from business date and room number
 */
export function buildDateRoomId(businessDate, roomNo) {
  return `${businessDate}_${roomNo}`;
}

/**
 * Create a standardized app error with code and message
 */
export function makeAppError(code, message) {
  const err = new Error(message || code);
  err.code = code;
  return err;
}

// ============================================================================
// CONFIGURATION & SETUP
// ============================================================================

/**
 * Retrieve application configuration from Firestore
 * @throws {Error} if config not found
 */
export async function getAppConfig(db) {
  try {
    const snap = await getDoc(doc(db, "settings", "app_config"));
    if (!snap.exists()) {
      throw makeAppError("CONFIG_NOT_FOUND", "App config not found");
    }
    return snap.data();
  } catch (err) {
    if (err.code === "CONFIG_NOT_FOUND") throw err;
    throw makeAppError("CONFIG_FETCH_ERROR", `Failed to fetch config: ${err.message}`);
  }
}

// ============================================================================
// LOGGING & AUDIT
// ============================================================================

/**
 * Write scan log entry to breakfast_logs collection
 * Used for all scan results including failures
 */
export async function writeScanLog(db, payload) {
  try {
    const logData = {
      business_date: payload.business_date || "",
      scan_time: serverTimestamp(),
      card_code: payload.card_code || "",
      room_no: payload.room_no || "",
      guest_name: payload.guest_name || "",
      entitled_pax: Number(payload.entitled_pax || 0),
      actual_pax: Number(payload.actual_pax || 0),
      package: payload.package || "",
      breakfast_eligible: !!payload.breakfast_eligible,
      result: payload.result || "",
      message: payload.message || "",
      device_name: payload.device_name || "",
      scanned_by: payload.scanned_by || ""
    };

    const result = await addDoc(collection(db, "breakfast_logs"), logData);
    return { logId: result.id, success: true };
  } catch (err) {
    console.error("Error writing scan log:", err);
    // Continue even if logging fails - don't block operations
    return { success: false, error: err.message };
  }
}

// ============================================================================
// FO OPERATIONS: ASSIGN / REASSIGN / CLEAR
// ============================================================================

/**
 * ASSIGN: Attach a card to a room
 * Rules:
 * - Room must exist in guest_daily
 * - Card must not be active elsewhere
 * - Room must have < max_active_cards_per_room
 */
export async function assignCardTx({
  db,
  userId,
  cardCodeInput,
  roomInput
}) {
  const cardCode = normalizeCardCode(cardCodeInput);
  const roomNo = normalizeRoomNo(roomInput);

  if (!cardCode) throw makeAppError("CARD_REQUIRED", "Please scan or enter card code");
  if (!roomNo) throw makeAppError("ROOM_REQUIRED", "Please enter room number");

  return runTransaction(db, async (tx) => {
    // Read all config first
    const configRef = doc(db, "settings", "app_config");
    const configSnap = await tx.get(configRef);
    if (!configSnap.exists()) {
      throw makeAppError("CONFIG_NOT_FOUND", "App config not found");
    }

    const config = configSnap.data();
    const businessDate = config.current_business_date;
    const maxCards = config.max_active_cards_per_room || 2;

    // Check if target room exists in guest_daily
    const guestRef = doc(db, "guest_daily", buildDateRoomId(businessDate, roomNo));
    const guestSnap = await tx.get(guestRef);
    if (!guestSnap.exists()) {
      throw makeAppError("ROOM_NOT_FOUND", "Room not found for current business date");
    }
    const guest = guestSnap.data();

    // Check if card already exists and is assigned
    const cardRef = doc(db, "card_bindings", cardCode);
    const cardSnap = await tx.get(cardRef);

    if (cardSnap.exists() && cardSnap.data().active === true) {
      const currentRoom = cardSnap.data().room_no || "";
      if (currentRoom === roomNo) {
        throw makeAppError("CARD_ALREADY_ASSIGNED_TO_THIS_ROOM", "This card is already assigned to this room");
      }
      throw makeAppError("CARD_ALREADY_ASSIGNED", "This card is already assigned. Use Reassign instead.");
    }

    // Count active cards in target room
    const activeCardsQ = query(
      collection(db, "card_bindings"),
      where("room_no", "==", roomNo),
      where("active", "==", true)
    );
    const activeCardsSnap = await tx.get(activeCardsQ);
    const activeCount = activeCardsSnap.size;

    if (activeCount >= maxCards) {
      throw makeAppError("ROOM_CARD_LIMIT_REACHED", "This room already has 2 active cards. Please clear one card first.");
    }

    // Prepare binding data
    const bindingData = {
      card_code: cardCode,
      active: true,
      room_no: roomNo,
      business_date: businessDate,
      guest_name: guest.guest_name || "",
      pax: Number(guest.pax || 0),
      package: guest.package || "",
      breakfast_eligible: !!guest.breakfast_eligible,
      assigned_at: serverTimestamp(),
      assigned_by: userId,
      updated_at: serverTimestamp(),
      updated_by: userId
    };

    // Prepare history record
    const historyRef = doc(collection(db, "card_history"));
    const historyData = {
      action: "assign",
      card_code: cardCode,
      old_room_no: "",
      new_room_no: roomNo,
      old_active: false,
      new_active: true,
      business_date: businessDate,
      guest_name: guest.guest_name || "",
      done_at: serverTimestamp(),
      done_by: userId,
      remarks: activeCount === 0 ? "assigned as card 1" : "assigned as card 2"
    };

    // Write order: all reads done, now write
    tx.set(cardRef, bindingData, { merge: true });
    tx.set(historyRef, historyData);

    return {
      ok: true,
      action: "assign",
      card_code: cardCode,
      room_no: roomNo,
      assigned_as_slot: activeCount + 1,
      message: `Card assigned as slot ${activeCount + 1}`
    };
  });
}

/**
 * REASSIGN: Move card from one room to another
 * Rules:
 * - Target room must exist in guest_daily
 * - Target room must have < max_active_cards_per_room
 * - Card remains active, just changes room
 */
export async function reassignCardTx({
  db,
  userId,
  cardCodeInput,
  roomInput
}) {
  const cardCode = normalizeCardCode(cardCodeInput);
  const targetRoomNo = normalizeRoomNo(roomInput);

  if (!cardCode) throw makeAppError("CARD_REQUIRED", "Please scan or enter card code");
  if (!targetRoomNo) throw makeAppError("ROOM_REQUIRED", "Please enter target room number");

  return runTransaction(db, async (tx) => {
    // Read config first
    const configRef = doc(db, "settings", "app_config");
    const configSnap = await tx.get(configRef);
    if (!configSnap.exists()) throw makeAppError("CONFIG_NOT_FOUND", "App config not found");

    const config = configSnap.data();
    const businessDate = config.current_business_date;
    const maxCards = config.max_active_cards_per_room || 2;

    // Read current card
    const cardRef = doc(db, "card_bindings", cardCode);
    const cardSnap = await tx.get(cardRef);

    let oldRoomNo = "";
    let oldActive = false;

    if (cardSnap.exists()) {
      const oldData = cardSnap.data();
      oldRoomNo = oldData.room_no || "";
      oldActive = !!oldData.active;
    }

    // Check if card is already assigned to target room
    if (oldActive && oldRoomNo === targetRoomNo) {
      throw makeAppError("CARD_ALREADY_ASSIGNED_TO_THIS_ROOM", "Card already assigned to target room");
    }

    // Check if target room exists
    const guestRef = doc(db, "guest_daily", buildDateRoomId(businessDate, targetRoomNo));
    const guestSnap = await tx.get(guestRef);
    if (!guestSnap.exists()) {
      throw makeAppError("ROOM_NOT_FOUND", "Target room not found for current business date");
    }
    const guest = guestSnap.data();

    // Count active cards in target room (excluding current card)
    const activeCardsQ = query(
      collection(db, "card_bindings"),
      where("room_no", "==", targetRoomNo),
      where("active", "==", true)
    );
    const activeCardsSnap = await tx.get(activeCardsQ);

    const targetActiveCardIds = activeCardsSnap.docs
      .map(d => d.id)
      .filter(id => id !== cardCode);

    if (targetActiveCardIds.length >= maxCards) {
      throw makeAppError("TARGET_ROOM_CARD_LIMIT_REACHED", "Target room already has 2 active cards");
    }

    // Prepare updated binding data
    const bindingData = {
      card_code: cardCode,
      active: true,
      room_no: targetRoomNo,
      business_date: businessDate,
      guest_name: guest.guest_name || "",
      pax: Number(guest.pax || 0),
      package: guest.package || "",
      breakfast_eligible: !!guest.breakfast_eligible,
      assigned_at: oldActive ? (cardSnap.data().assigned_at || serverTimestamp()) : serverTimestamp(),
      assigned_by: oldActive ? (cardSnap.data().assigned_by || userId) : userId,
      updated_at: serverTimestamp(),
      updated_by: userId
    };

    // Prepare history record
    const historyRef = doc(collection(db, "card_history"));
    const historyData = {
      action: "reassign",
      card_code: cardCode,
      old_room_no: oldRoomNo,
      new_room_no: targetRoomNo,
      old_active: oldActive,
      new_active: true,
      business_date: businessDate,
      guest_name: guest.guest_name || "",
      done_at: serverTimestamp(),
      done_by: userId,
      remarks: `moved from ${oldRoomNo || "-"} to ${targetRoomNo}`
    };

    // Write
    tx.set(cardRef, bindingData, { merge: true });
    tx.set(historyRef, historyData);

    return {
      ok: true,
      action: "reassign",
      card_code: cardCode,
      old_room_no: oldRoomNo,
      new_room_no: targetRoomNo,
      message: `Card reassigned from ${oldRoomNo || "unassigned"} to ${targetRoomNo}`
    };
  });
}

/**
 * CLEAR: Deactivate a card
 * Rules:
 * - Clears room-related fields
 * - Does not affect other active cards in same room
 */
export async function clearCardTx({
  db,
  userId,
  cardCodeInput
}) {
  const cardCode = normalizeCardCode(cardCodeInput);
  if (!cardCode) throw makeAppError("CARD_REQUIRED", "Please scan or enter card code");

  return runTransaction(db, async (tx) => {
    const cardRef = doc(db, "card_bindings", cardCode);
    const cardSnap = await tx.get(cardRef);

    if (!cardSnap.exists()) {
      throw makeAppError("CARD_NOT_FOUND", "Card not found in system");
    }

    const current = cardSnap.data();

    if (!current.active) {
      throw makeAppError("CARD_ALREADY_UNASSIGNED", "This card is already unassigned");
    }

    const oldRoomNo = current.room_no || "";
    const oldGuestName = current.guest_name || "";
    const oldBusinessDate = current.business_date || "";

    // Prepare cleared data
    const clearedData = {
      card_code: cardCode,
      active: false,
      room_no: "",
      business_date: "",
      guest_name: "",
      pax: 0,
      package: "",
      breakfast_eligible: false,
      assigned_at: null,
      assigned_by: "",
      updated_at: serverTimestamp(),
      updated_by: userId
    };

    // Prepare history record
    const historyRef = doc(collection(db, "card_history"));
    const historyData = {
      action: "clear",
      card_code: cardCode,
      old_room_no: oldRoomNo,
      new_room_no: "",
      old_active: true,
      new_active: false,
      business_date: oldBusinessDate,
      guest_name: oldGuestName,
      done_at: serverTimestamp(),
      done_by: userId,
      remarks: "card cleared"
    };

    // Write
    tx.set(cardRef, clearedData, { merge: false });
    tx.set(historyRef, historyData);

    return {
      ok: true,
      action: "clear",
      card_code: cardCode,
      old_room_no: oldRoomNo,
      message: `Card cleared from ${oldRoomNo}`
    };
  });
}

// ============================================================================
// FO SEARCH ROOM
// ============================================================================

/**
 * Search room details with card slots info
 * Returns: guest info, check-in status, and active card slots
 */
export async function searchRoom(db, roomNumber) {
  try {
    const roomNo = normalizeRoomNo(roomNumber);
    if (!roomNo) throw makeAppError("ROOM_REQUIRED", "Please enter room number");

    const config = await getAppConfig(db);
    const businessDate = config.current_business_date;

    // Read guest_daily
    const guestSnap = await getDoc(doc(db, "guest_daily", buildDateRoomId(businessDate, roomNo)));
    if (!guestSnap.exists()) {
      throw makeAppError("ROOM_NOT_FOUND", "Room not found in guest list for this date");
    }

    const guest = guestSnap.data();

    // Read active cards for this room
    const cardsQ = query(
      collection(db, "card_bindings"),
      where("room_no", "==", roomNo),
      where("active", "==", true)
    );
    const cardsSnap = await getDocs(cardsQ);
    
    const activeCards = cardsSnap.docs.map(d => d.data().card_code);
    const cardSlot1 = activeCards[0] || "-";
    const cardSlot2 = activeCards[1] || "-";

    // Read room_checkin_daily to check if already checked in
    const checkinSnap = await getDoc(doc(db, "room_checkin_daily", buildDateRoomId(businessDate, roomNo)));
    const checkedInToday = checkinSnap.exists();

    return {
      ok: true,
      room_no: roomNo,
      guest_name: guest.guest_name || "",
      pax: guest.pax || 0,
      package: guest.package || "",
      breakfast_eligible: !!guest.breakfast_eligible,
      checked_in_today: checkedInToday,
      card_slot_1: cardSlot1,
      card_slot_2: cardSlot2,
      active_card_count: activeCards.length
    };
  } catch (err) {
    if (err.code) throw err;
    throw makeAppError("SEARCH_ERROR", err.message);
  }
}

// ============================================================================
// RESTAURANT OPERATIONS: VALIDATION & CHECK-IN
// ============================================================================

/**
 * VALIDATE SCAN
 * Performs business logic validation without creating records
 * Returns detailed validation result with all relevant info
 */
export async function validateScan({
  db,
  userId,
  deviceName,
  cardCodeInput
}) {
  const cardCode = normalizeCardCode(cardCodeInput);
  
  if (!cardCode) {
    throw makeAppError("CARD_REQUIRED", "Please scan or enter card code");
  }

  try {
    const config = await getAppConfig(db);
    const businessDate = config.current_business_date;

    // Read card binding
    const cardSnap = await getDoc(doc(db, "card_bindings", cardCode));
    if (!cardSnap.exists()) {
      return {
        ok: false,
        result: "invalid_card",
        business_date: businessDate,
        card_code: cardCode,
        room_no: "",
        guest_name: "",
        entitled_pax: 0,
        actual_pax: 0,
        package: "",
        breakfast_eligible: false,
        message: "Card not found in system",
        scanned_by: userId,
        device_name: deviceName
      };
    }

    const binding = cardSnap.data();

    // Check if card is active and assigned
    if (!binding.active || !binding.room_no) {
      return {
        ok: false,
        result: "unassigned_card",
        business_date: businessDate,
        card_code: cardCode,
        room_no: "",
        guest_name: "",
        entitled_pax: 0,
        actual_pax: 0,
        package: "",
        breakfast_eligible: false,
        message: "This card is not assigned to any room",
        scanned_by: userId,
        device_name: deviceName
      };
    }

    const roomNo = binding.room_no;

    // Read guest_daily
    const guestSnap = await getDoc(doc(db, "guest_daily", buildDateRoomId(businessDate, roomNo)));
    if (!guestSnap.exists()) {
      return {
        ok: false,
        result: "room_not_found",
        business_date: businessDate,
        card_code: cardCode,
        room_no: roomNo,
        guest_name: binding.guest_name || "",
        entitled_pax: Number(binding.pax || 0),
        actual_pax: 0,
        package: binding.package || "",
        breakfast_eligible: !!binding.breakfast_eligible,
        message: "Assigned room not found in today's guest list",
        scanned_by: userId,
        device_name: deviceName
      };
    }

    const guest = guestSnap.data();

    // Check breakfast eligibility
    if (!guest.breakfast_eligible) {
      return {
        ok: false,
        result: "not_eligible",
        business_date: businessDate,
        card_code: cardCode,
        room_no: roomNo,
        guest_name: guest.guest_name || "",
        entitled_pax: Number(guest.pax || 0),
        actual_pax: 0,
        package: guest.package || "",
        breakfast_eligible: false,
        message: "Room is not eligible for breakfast",
        scanned_by: userId,
        device_name: deviceName
      };
    }

    // Check for duplicate check-in
    const checkinRef = doc(db, "room_checkin_daily", buildDateRoomId(businessDate, roomNo));
    const checkinSnap = await getDoc(checkinRef);

    if (checkinSnap.exists()) {
      return {
        ok: false,
        result: "already_checked_in",
        business_date: businessDate,
        card_code: cardCode,
        room_no: roomNo,
        guest_name: guest.guest_name || "",
        entitled_pax: Number(guest.pax || 0),
        actual_pax: Number(guest.pax || 0),
        package: guest.package || "",
        breakfast_eligible: true,
        message: "Room already checked in today",
        scanned_by: userId,
        device_name: deviceName
      };
    }

    // Valid scan
    return {
      ok: true,
      result: "valid",
      business_date: businessDate,
      card_code: cardCode,
      room_no: roomNo,
      guest_name: guest.guest_name || "",
      entitled_pax: Number(guest.pax || 0),
      actual_pax: Number(guest.pax || 0),
      package: guest.package || "",
      breakfast_eligible: true,
      message: "Ready for breakfast check-in",
      scanned_by: userId,
      device_name: deviceName
    };
  } catch (err) {
    if (err.code) throw err;
    throw makeAppError("VALIDATION_ERROR", err.message);
  }
}

/**
 * CONFIRM CHECK-IN
 * Transaction to create room_checkin_daily and breakfast_logs records
 * Double-checks validation rules inside transaction to prevent race conditions
 * Uses room_checkin_daily/{doc_id} as duplicate lock
 */
export async function confirmCheckinTx({
  db,
  userId,
  deviceName,
  cardCodeInput,
  actualPaxInput = null
}) {
  const cardCode = normalizeCardCode(cardCodeInput);
  if (!cardCode) throw makeAppError("CARD_REQUIRED", "Please scan or enter card code");

  return runTransaction(db, async (tx) => {
    // Read config
    const configRef = doc(db, "settings", "app_config");
    const configSnap = await tx.get(configRef);
    if (!configSnap.exists()) throw makeAppError("CONFIG_NOT_FOUND", "App config not found");

    const config = configSnap.data();
    const businessDate = config.current_business_date;

    // Read card binding
    const cardRef = doc(db, "card_bindings", cardCode);
    const cardSnap = await tx.get(cardRef);
    if (!cardSnap.exists()) {
      throw makeAppError("INVALID_CARD", "Card not found in system");
    }

    const binding = cardSnap.data();
    if (!binding.active || !binding.room_no) {
      throw makeAppError("UNASSIGNED_CARD", "This card is not assigned to any room");
    }

    const roomNo = binding.room_no;

    // Read guest_daily
    const guestRef = doc(db, "guest_daily", buildDateRoomId(businessDate, roomNo));
    const guestSnap = await tx.get(guestRef);
    if (!guestSnap.exists()) {
      throw makeAppError("ROOM_NOT_FOUND", "Assigned room not found in today's guest list");
    }

    const guest = guestSnap.data();
    if (!guest.breakfast_eligible) {
      throw makeAppError("NOT_ELIGIBLE", "Room is not eligible for breakfast");
    }

    // Check for existing check-in record (duplicate lock)
    const roomCheckinRef = doc(db, "room_checkin_daily", buildDateRoomId(businessDate, roomNo));
    const roomCheckinSnap = await tx.get(roomCheckinRef);

    if (roomCheckinSnap.exists()) {
      throw makeAppError("ALREADY_CHECKED_IN", "Room already checked in today");
    }

    // Prepare check-in data
    const entitledPax = Number(guest.pax || 0);
    const actualPax = actualPaxInput == null ? entitledPax : Number(actualPaxInput || 0);

    const logRef = doc(collection(db, "breakfast_logs"));

    const roomCheckinData = {
      doc_id: buildDateRoomId(businessDate, roomNo),
      business_date: businessDate,
      room_no: roomNo,
      checked_in: true,
      first_checkin_at: serverTimestamp(),
      first_card_code: cardCode,
      guest_name: guest.guest_name || "",
      entitled_pax: entitledPax,
      actual_pax: actualPax,
      package: guest.package || "",
      confirmed_by: userId,
      device_name: deviceName,
      log_ref_id: logRef.id
    };

    const logData = {
      business_date: businessDate,
      scan_time: serverTimestamp(),
      card_code: cardCode,
      room_no: roomNo,
      guest_name: guest.guest_name || "",
      entitled_pax: entitledPax,
      actual_pax: actualPax,
      package: guest.package || "",
      breakfast_eligible: true,
      result: "checked_in",
      message: "valid check-in",
      device_name: deviceName,
      scanned_by: userId
    };

    // Transaction write (all reads completed, now write)
    tx.set(roomCheckinRef, roomCheckinData);
    tx.set(logRef, logData);

    return {
      ok: true,
      result: "checked_in",
      card_code: cardCode,
      room_no: roomNo,
      guest_name: guest.guest_name || "",
      entitled_pax: entitledPax,
      actual_pax: actualPax,
      package: guest.package || "",
      log_id: logRef.id,
      message: "Check-in confirmed"
    };
  });
}

/**
 * HANDLE RESTAURANT SCAN
 * Main entry point for restaurant scanner flow
 * Validates first, then either shows result (manual) or auto-confirms (auto)
 * Always creates a scan log for audit trail
 */
export async function handleRestaurantScan({
  db,
  userId,
  deviceName,
  cardCodeInput,
  checkinMode,
  actualPaxInput = null
}) {
  try {
    // Always validate first
    const validation = await validateScan({
      db,
      userId,
      deviceName,
      cardCodeInput
    });

    // Always log the scan
    await writeScanLog(db, validation);

    // If invalid, return result
    if (!validation.ok) {
      return validation;
    }

    // If valid and manual mode, return for user confirmation
    if (checkinMode === "manual") {
      return {
        ...validation,
        waiting_for_confirmation: true
      };
    }

    // If valid and auto mode, immediately confirm
    if (checkinMode === "auto") {
      try {
        const confirmResult = await confirmCheckinTx({
          db,
          userId,
          deviceName,
          cardCodeInput,
          actualPaxInput
        });
        // Log was already created by writeScanLog above with "valid" status
        return confirmResult;
      } catch (err) {
        // Handle race condition: another device checked in same room
        if (err.code === "ALREADY_CHECKED_IN") {
          const alreadyPayload = {
            ...validation,
            ok: false,
            result: "already_checked_in",
            message: "Room already checked in today (check-in happened while scanning)"
          };
          await writeScanLog(db, alreadyPayload);
          return alreadyPayload;
        }
        throw err;
      }
    }

    return validation;
  } catch (err) {
    if (err.code) {
      throw err;
    }
    throw makeAppError("SCAN_ERROR", err.message);
  }
}

/**
 * MANUAL MODE: Confirm after validation
 * Called when user presses confirm button in manual mode
 */
export async function confirmManualCheckin({
  db,
  userId,
  deviceName,
  cardCodeInput,
  actualPaxInput = null
}) {
  try {
    const result = await confirmCheckinTx({
      db,
      userId,
      deviceName,
      cardCodeInput,
      actualPaxInput
    });

    // Update log with confirmed status
    await writeScanLog(db, {
      business_date: result.business_date,
      card_code: result.card_code,
      room_no: result.room_no,
      guest_name: result.guest_name,
      entitled_pax: result.entitled_pax,
      actual_pax: result.actual_pax,
      package: result.package,
      breakfast_eligible: true,
      result: "checked_in",
      message: "Manual confirmation - valid check-in",
      device_name: deviceName,
      scanned_by: userId
    });

    return result;
  } catch (err) {
    if (err.code === "ALREADY_CHECKED_IN") {
      // Log the duplicate attempt
      await writeScanLog(db, {
        business_date: "",
        card_code: normalizeCardCode(cardCodeInput),
        room_no: "",
        guest_name: "",
        entitled_pax: 0,
        actual_pax: 0,
        package: "",
        breakfast_eligible: false,
        result: "already_checked_in",
        message: "Duplicate confirmation attempt blocked",
        device_name: deviceName,
        scanned_by: userId
      });
    }
    if (err.code) throw err;
    throw makeAppError("CONFIRMATION_ERROR", err.message);
  }
}

// ============================================================================
// HELPER QUERIES
// ============================================================================

/**
 * Get all active cards for a specific room
 */
export async function getActiveCardsForRoom(db, roomNo, businessDate) {
  try {
    const q = query(
      collection(db, "card_bindings"),
      where("room_no", "==", roomNo),
      where("active", "==", true),
      where("business_date", "==", businessDate)
    );
    const snap = await getDocs(q);
    return snap.docs.map(doc => ({
      card_code: doc.id,
      ...doc.data()
    }));
  } catch (err) {
    throw makeAppError("QUERY_ERROR", `Failed to fetch active cards: ${err.message}`);
  }
}

/**
 * Get scan logs for a room on a specific date
 */
export async function getScanLogsForRoom(db, businessDate, roomNo) {
  try {
    const q = query(
      collection(db, "breakfast_logs"),
      where("business_date", "==", businessDate),
      where("room_no", "==", roomNo)
    );
    const snap = await getDocs(q);
    return snap.docs.map(doc => ({
      logId: doc.id,
      ...doc.data()
    }));
  } catch (err) {
    throw makeAppError("QUERY_ERROR", `Failed to fetch scan logs: ${err.message}`);
  }
}

/**
 * Get all scan logs for a specific date
 */
export async function getScanLogsByDate(db, businessDate) {
  try {
    const q = query(
      collection(db, "breakfast_logs"),
      where("business_date", "==", businessDate)
    );
    const snap = await getDocs(q);
    return snap.docs.map(doc => ({
      logId: doc.id,
      ...doc.data()
    }));
  } catch (err) {
    throw makeAppError("QUERY_ERROR", `Failed to fetch scan logs: ${err.message}`);
  }
}

/**
 * Get card history for a specific card
 */
export async function getCardHistory(db, cardCode) {
  try {
    const q = query(
      collection(db, "card_history"),
      where("card_code", "==", cardCode)
    );
    const snap = await getDocs(q);
    return snap.docs.map(doc => ({
      historyId: doc.id,
      ...doc.data()
    }));
  } catch (err) {
    throw makeAppError("QUERY_ERROR", `Failed to fetch card history: ${err.message}`);
  }
}

export default {
  normalizeCardCode,
  normalizeRoomNo,
  buildDateRoomId,
  makeAppError,
  getAppConfig,
  writeScanLog,
  assignCardTx,
  reassignCardTx,
  clearCardTx,
  searchRoom,
  validateScan,
  confirmCheckinTx,
  handleRestaurantScan,
  confirmManualCheckin,
  getActiveCardsForRoom,
  getScanLogsForRoom,
  getScanLogsByDate,
  getCardHistory
};
