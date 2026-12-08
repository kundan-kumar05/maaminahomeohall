const SPREADSHEET_ID = "1jW_y5T4gYgbohnRFceuujvrQxTLq2udRT2zu-T4q7F8";
const SHEET_NAME = "Appointments";

const EXPECTED_HEADERS = [
  "Booking ID",
  "Booking Date",
  "Patient Name",
  "Phone Number",
  "Preferred Appointment Date",
  "Preferred Time",
  "Status",
  "Source"
];

const ALLOWED_STATUSES = ["Pending", "Confirmed", "Rejected", "Rescheduled"];

function doPost(e) {
  const lock = LockService.getScriptLock();

  try {
    const data = JSON.parse((e && e.postData && e.postData.contents) || "{}");

    // Verify backend shared secret
    const properties = PropertiesService.getScriptProperties();
    const savedSecret = properties.getProperty("GOOGLE_SHEETS_SHARED_SECRET");

    if (!savedSecret || data.secret !== savedSecret) {
      return response(false, "Unauthorized request");
    }

    const action = String(data.action || "create").trim();

    if (action === "list") {
      return handleListAppointments();
    }

    if (action === "getByBookingId") {
      return handleGetByBookingId(data.bookingId);
    }

    if (action === "updateStatus") {
      return handleUpdateStatus(lock, data);
    }

    return handleCreateAppointment(lock, data);
  } catch (error) {
    return response(false, "Unable to process appointment request");
  } finally {
    if (lock.hasLock()) {
      lock.releaseLock();
    }
  }
}

function getValidatedSheet() {
  const spreadsheet = SpreadsheetApp.openById(SPREADSHEET_ID);
  const sheet = spreadsheet.getSheetByName(SHEET_NAME);

  if (!sheet) {
    return { error: "Appointments sheet not found" };
  }

  const actualHeaders = sheet.getRange(1, 1, 1, 8).getDisplayValues()[0];
  if (actualHeaders.some((header, i) => header.trim() !== EXPECTED_HEADERS[i])) {
    return { error: "Please check the spreadsheet headers" };
  }

  return { sheet };
}

function formatRowAsAppointment(rowValues, displayValues) {
  const tz = "Asia/Kolkata";
  const bookingDateCell = rowValues[1];
  const prefDateCell = rowValues[4];

  const bookingDate = bookingDateCell instanceof Date
    ? Utilities.formatDate(bookingDateCell, tz, "yyyy-MM-dd HH:mm:ss 'IST'")
    : String(displayValues[1] || "").trim();

  const appointmentDate = prefDateCell instanceof Date
    ? Utilities.formatDate(prefDateCell, tz, "yyyy-MM-dd")
    : String(displayValues[4] || "").trim();

  return {
    bookingId: String(displayValues[0] || "").trim(),
    bookingDate: bookingDate,
    patientName: String(displayValues[2] || "").trim(),
    phoneNumber: String(displayValues[3] || "").trim(),
    appointmentDate: appointmentDate,
    preferredTime: String(displayValues[5] || "").trim(),
    status: String(displayValues[6] || "Pending").trim() || "Pending",
    source: String(displayValues[7] || "").trim()
  };
}

function handleListAppointments() {
  const { sheet, error } = getValidatedSheet();
  if (error) return response(false, error);

  const lastRow = sheet.getLastRow();
  if (lastRow < 2) {
    return response(true, "Appointments fetched", { appointments: [] });
  }

  const numRows = lastRow - 1;
  const rawValues = sheet.getRange(2, 1, numRows, 8).getValues();
  const displayValues = sheet.getRange(2, 1, numRows, 8).getDisplayValues();

  const appointments = [];
  for (let i = 0; i < numRows; i++) {
    const appt = formatRowAsAppointment(rawValues[i], displayValues[i]);
    if (appt.bookingId) {
      appointments.push(appt);
    }
  }

  appointments.reverse();
  return response(true, "Appointments fetched", { appointments: appointments });
}

function handleGetByBookingId(rawBookingId) {
  const bookingId = String(rawBookingId || "").trim().toUpperCase();
  if (!bookingId) {
    return response(false, "Booking ID is required");
  }

  const { sheet, error } = getValidatedSheet();
  if (error) return response(false, error);

  const lastRow = sheet.getLastRow();
  if (lastRow < 2) {
    return response(false, "Booking ID not found");
  }

  const numRows = lastRow - 1;
  const rawValues = sheet.getRange(2, 1, numRows, 8).getValues();
  const displayValues = sheet.getRange(2, 1, numRows, 8).getDisplayValues();

  for (let i = 0; i < numRows; i++) {
    const rowId = String(displayValues[i][0] || "").trim().toUpperCase();
    if (rowId === bookingId) {
      return response(true, "Appointment found", {
        appointment: formatRowAsAppointment(rawValues[i], displayValues[i])
      });
    }
  }

  return response(false, "Booking ID not found");
}

function handleUpdateStatus(lock, data) {
  const bookingId = String(data.bookingId || "").trim().toUpperCase();
  const newStatus = String(data.status || "").trim();
  const newDate = String(data.appointmentDate || "").trim();
  const newTime = String(data.preferredTime || "").trim();

  if (!bookingId) {
    return response(false, "Booking ID is required");
  }

  if (ALLOWED_STATUSES.indexOf(newStatus) === -1) {
    return response(false, "Invalid appointment status");
  }

  if (newStatus === "Rescheduled" && (!newDate || !newTime)) {
    return response(false, "New appointment date and time are required to reschedule");
  }

  if (newDate.length > 50 || newTime.length > 30) {
    return response(false, "Invalid appointment date or time");
  }

  lock.waitLock(10000);

  const { sheet, error } = getValidatedSheet();
  if (error) return response(false, error);

  const lastRow = sheet.getLastRow();
  if (lastRow < 2) {
    return response(false, "Booking ID not found");
  }

  const numRows = lastRow - 1;
  const displayIds = sheet.getRange(2, 1, numRows, 1).getDisplayValues();

  let targetRow = -1;
  for (let i = 0; i < numRows; i++) {
    if (String(displayIds[i][0] || "").trim().toUpperCase() === bookingId) {
      targetRow = i + 2;
      break;
    }
  }

  if (targetRow === -1) {
    return response(false, "Booking ID not found");
  }

  if (newDate) {
    sheet.getRange(targetRow, 5).setValue(newDate);
  }
  if (newTime) {
    sheet.getRange(targetRow, 6).setValue(newTime);
  }
  sheet.getRange(targetRow, 7).setValue(newStatus);
  SpreadsheetApp.flush();

  const updatedRaw = sheet.getRange(targetRow, 1, 1, 8).getValues()[0];
  const updatedDisplay = sheet.getRange(targetRow, 1, 1, 8).getDisplayValues()[0];

  return response(true, "Appointment updated", {
    appointment: formatRowAsAppointment(updatedRaw, updatedDisplay)
  });
}

function handleCreateAppointment(lock, data) {
  const name = String(data.patientName || "").trim();
  const phone = String(data.phoneNumber || "").trim();
  const date = String(data.appointmentDate || "").trim();
  const time = String(data.preferredTime || "").trim();

  const digits = phone.replace(/\D/g, "");

  if (!name || !phone || !date || !time) {
    return response(false, "All appointment details are required");
  }

  if (!/^[a-zA-Z0-9 .'-]{2,100}$/.test(name)) {
    return response(false, "Invalid patient name");
  }

  if (!(digits.length === 10 || (digits.length === 12 && digits.startsWith("91")))) {
    return response(false, "Invalid phone number");
  }

  if (date.length > 50 || time.length > 30) {
    return response(false, "Invalid appointment date or time");
  }

  lock.waitLock(10000);

  const { sheet, error } = getValidatedSheet();
  if (error) return response(false, error);

  const bookingId = "MMH-" + Utilities.getUuid().substring(0, 8).toUpperCase();
  const bookingDate = new Date();
  const source = String(data.source || "Website AI Chatbot").trim() || "Website AI Chatbot";

  sheet.appendRow([
    bookingId,
    bookingDate,
    name,
    phone,
    date,
    time,
    "Pending",
    source
  ]);

  SpreadsheetApp.flush();

  return response(true, "Appointment request saved", {
    bookingId: bookingId,
    status: "Pending"
  });
}

function response(success, message, extra = {}) {
  return ContentService
    .createTextOutput(JSON.stringify({
      success: success,
      message: message,
      ...extra
    }))
    .setMimeType(ContentService.MimeType.JSON);
}
