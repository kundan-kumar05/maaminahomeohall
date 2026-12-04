const mongoose = require('mongoose');

const historyEntrySchema = new mongoose.Schema(
  {
    role: { type: String, enum: ['user', 'model'], required: true },
    text: { type: String, required: true },
    variant: { type: String, default: null },
    timestamp: { type: String, default: '' },
  },
  { _id: false }
);

const chatSessionSchema = new mongoose.Schema(
  {
    sessionId: { type: String, required: true, unique: true, index: true },
    state: {
      type: String,
      enum: [
        'IDLE',
        'AWAITING_CONSENT',
        'AWAITING_NAME',
        'AWAITING_PHONE',
        'AWAITING_DATE',
        'AWAITING_TIME',
        'AWAITING_FINAL_CONFIRMATION',
        'SUBMITTING_APPOINTMENT',
        'COMPLETED',
        'CANCELLED',
      ],
      default: 'IDLE',
    },
    consent: { type: Boolean, default: false },
    patientName: { type: String, default: '' },
    phoneNumber: { type: String, default: '' },
    phoneDigits: { type: String, default: '' },
    preferredDate: { type: String, default: '' },
    preferredTime: { type: String, default: '' },
    bookingId: { type: String, default: '' },
    idempotencyKey: { type: String, default: '' },
    language: { type: String, enum: ['en', 'hi'], default: 'en' },
    history: { type: [historyEntrySchema], default: [] },
    expiresAt: {
      type: Date,
      default: () => new Date(Date.now() + 24 * 60 * 60 * 1000),
      index: { expires: 0 },
    },
  },
  { timestamps: true }
);

module.exports = mongoose.model('ChatSession', chatSessionSchema);
