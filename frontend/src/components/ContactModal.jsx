import { useState } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import {
  FiX,
  FiUser,
  FiPhone,
  FiCalendar,
  FiClock,
  FiCheckCircle,
  FiAlertCircle,
} from 'react-icons/fi';
import { submitChatbotAppointment } from '../services/api';
import './ContactModal.css';

const TIME_SLOTS_WEEKDAY = ['10:00 AM', '11:30 AM', '01:00 PM', '04:00 PM', '05:30 PM', '06:30 PM'];
const TIME_SLOTS_SUNDAY = ['10:30 AM', '12:00 PM', '01:00 PM'];

function getLocalIsoDate(offsetDays = 0) {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function isSundayIso(isoDate) {
  if (!isoDate || !/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) return false;
  const [y, m, d] = isoDate.split('-').map(Number);
  return new Date(y, m - 1, d).getDay() === 0;
}

function createIdempotencyKey() {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) {
    return crypto.randomUUID();
  }
  return `modal-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

const createInitialForm = () => ({
  patientName: '',
  phoneNumber: '',
  preferredDate: getLocalIsoDate(1),
  preferredTime: '10:30 AM',
  consent: false,
});

const ContactModal = ({ isOpen, onClose }) => {
  const [form, setForm] = useState(createInitialForm);
  const [errors, setErrors] = useState({});
  const [step, setStep] = useState('form'); // form | confirm | success
  const [idempotencyKey, setIdempotencyKey] = useState('');
  const [loading, setLoading] = useState(false);
  const [submitError, setSubmitError] = useState('');
  const [bookingResult, setBookingResult] = useState(null);

  const minDate = getLocalIsoDate(0);
  const maxDate = getLocalIsoDate(90);

  const validate = () => {
    const errs = {};
    const name = form.patientName.trim().replace(/\s+/g, ' ');
    if (!name) {
      errs.patientName = 'Patient name is required';
    } else if (name.length < 2 || name.length > 80 || !/^[a-zA-Z0-9 .'-]{2,80}$/.test(name)) {
      errs.patientName = 'Enter a valid name in English letters (2–80 characters)';
    }

    const digits = form.phoneNumber.replace(/\D/g, '');
    if (!digits) {
      errs.phoneNumber = 'Phone number is required';
    } else if (!(digits.length === 10 || (digits.length === 12 && digits.startsWith('91')))) {
      errs.phoneNumber = 'Enter a valid 10-digit mobile number (or 91 + 10 digits)';
    }

    if (!form.preferredDate) {
      errs.preferredDate = 'Preferred date is required';
    } else if (form.preferredDate < minDate || form.preferredDate > maxDate) {
      errs.preferredDate = 'Choose a date from today within the next 90 days';
    }

    const time = form.preferredTime.trim();
    if (!time || time.length < 2 || time.length > 30) {
      errs.preferredTime = 'Please select or enter a preferred time';
    }

    if (!form.consent) {
      errs.consent = 'Please confirm consent so our clinic can contact you';
    }

    return errs;
  };

  const handleChange = (e) => {
    const { name, value, type, checked } = e.target;
    const nextVal = type === 'checkbox' ? checked : value;
    setForm((prev) => ({ ...prev, [name]: nextVal }));
    if (errors[name]) setErrors((prev) => ({ ...prev, [name]: '' }));
    if (submitError) setSubmitError('');
  };

  const handleReview = (e) => {
    e.preventDefault();
    const errs = validate();
    if (Object.keys(errs).length > 0) {
      setErrors(errs);
      return;
    }
    setSubmitError('');
    setIdempotencyKey(createIdempotencyKey());
    setStep('confirm');
  };

  const handleConfirmSubmit = async () => {
    if (loading) return;
    setLoading(true);
    setSubmitError('');

    try {
      const res = await submitChatbotAppointment({
        patientName: form.patientName.trim().replace(/\s+/g, ' '),
        phoneNumber: form.phoneNumber.trim(),
        preferredDate: form.preferredDate,
        preferredTime: form.preferredTime.trim().replace(/\s+/g, ' '),
        consent: true,
        confirmed: true,
        idempotencyKey: idempotencyKey || createIdempotencyKey(),
        source: 'Website Booking Form',
      });

      const bookingId = res?.data?.bookingId;
      if (!res?.data?.success || !bookingId) {
        throw new Error('Missing booking reference from server.');
      }

      setBookingResult({
        bookingId,
        status: res?.data?.status || 'Pending',
        patientName: form.patientName.trim(),
        preferredDate: form.preferredDate,
        preferredTime: form.preferredTime.trim(),
      });
      setStep('success');
    } catch (err) {
      setSubmitError(
        err?.response?.data?.message ||
          'Could not submit your appointment request right now. Please try again or call +91 9135363590.'
      );
    } finally {
      setLoading(false);
    }
  };

  const handleClose = () => {
    setStep('form');
    setErrors({});
    setSubmitError('');
    setBookingResult(null);
    setIdempotencyKey('');
    setForm(createInitialForm());
    onClose();
  };

  const overlayVariants = {
    hidden: { opacity: 0 },
    visible: { opacity: 1 },
  };

  const modalVariants = {
    hidden: { opacity: 0, scale: 0.85, y: 40 },
    visible: { opacity: 1, scale: 1, y: 0, transition: { type: 'spring', stiffness: 280, damping: 24 } },
    exit: { opacity: 0, scale: 0.85, y: 40, transition: { duration: 0.2 } },
  };

  const timeOptions = isSundayIso(form.preferredDate)
    ? TIME_SLOTS_SUNDAY
    : TIME_SLOTS_WEEKDAY;

  return (
    <AnimatePresence>
      {isOpen && (
        <motion.div
          className="modal-overlay"
          variants={overlayVariants}
          initial="hidden"
          animate="visible"
          exit="hidden"
          onClick={handleClose}
        >
          <motion.div
            className="modal"
            variants={modalVariants}
            initial="hidden"
            animate="visible"
            exit="exit"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Header */}
            <div className="modal-header">
              <div>
                <h2 className="modal-title">Book Appointment</h2>
                <p className="modal-subtitle">
                  Maa Meena Homeo Hall · Instant request with booking reference ID
                </p>
              </div>
              <button className="modal-close" onClick={handleClose} aria-label="Close modal">
                <FiX />
              </button>
            </div>

            {/* Body */}
            <div className="modal-body">
              <AnimatePresence mode="wait">
                {step === 'success' && bookingResult ? (
                  <motion.div
                    key="success"
                    className="modal-success"
                    initial={{ opacity: 0, scale: 0.88 }}
                    animate={{ opacity: 1, scale: 1 }}
                    transition={{ type: 'spring', stiffness: 200 }}
                  >
                    <div className="success-icon">
                      <FiCheckCircle />
                    </div>
                    <h3>Appointment Request Submitted!</h3>
                    <div className="booking-ref-box">
                      <span>Your Booking Reference</span>
                      <strong>{bookingResult.bookingId}</strong>
                      <small>Status: {bookingResult.status} (Awaiting Clinic Confirmation)</small>
                    </div>
                    <p>
                      Thank you, <strong>{bookingResult.patientName}</strong>! Your appointment
                      request for <strong>{bookingResult.preferredDate}</strong> at{' '}
                      <strong>{bookingResult.preferredTime}</strong> has been submitted
                      successfully. Our clinic will contact you to confirm your appointment.
                    </p>
                    <button className="btn btn-primary" onClick={handleClose}>
                      Done
                    </button>
                  </motion.div>
                ) : step === 'confirm' ? (
                  <motion.div
                    key="confirm"
                    className="modal-confirm-step"
                    initial={{ opacity: 0, y: 12 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={{ opacity: 0, y: -12 }}
                  >
                    <h3 className="confirm-heading">Confirm Your Appointment Details</h3>
                    <p className="confirm-sub">
                      Please verify your details before submitting to our clinic schedule:
                    </p>

                    <div className="confirm-summary-card">
                      <div className="confirm-row">
                        <span>Patient Name</span>
                        <strong>{form.patientName.trim()}</strong>
                      </div>
                      <div className="confirm-row">
                        <span>Phone Number</span>
                        <strong>{form.phoneNumber.trim()}</strong>
                      </div>
                      <div className="confirm-row">
                        <span>Appointment Date</span>
                        <strong>{form.preferredDate}</strong>
                      </div>
                      <div className="confirm-row">
                        <span>Preferred Time</span>
                        <strong>{form.preferredTime.trim()}</strong>
                      </div>
                      <div className="confirm-row">
                        <span>Initial Status</span>
                        <strong>Pending (Clinic will call to confirm)</strong>
                      </div>
                    </div>

                    {submitError && (
                      <div className="modal-error-banner" role="alert">
                        <FiAlertCircle />
                        <span>{submitError}</span>
                      </div>
                    )}

                    <div className="modal-actions">
                      <button
                        type="button"
                        className="btn btn-outline-green"
                        onClick={() => {
                          setSubmitError('');
                          setStep('form');
                        }}
                        disabled={loading}
                      >
                        Edit Details
                      </button>
                      <button
                        type="button"
                        className="btn btn-primary"
                        onClick={handleConfirmSubmit}
                        disabled={loading}
                      >
                        {loading ? <span className="spinner" /> : null}
                        {loading ? 'Submitting...' : 'Confirm & Submit'}
                      </button>
                    </div>
                  </motion.div>
                ) : (
                  <motion.form
                    key="form"
                    className="modal-form"
                    onSubmit={handleReview}
                    initial={{ opacity: 0 }}
                    animate={{ opacity: 1 }}
                  >
                    <div className="form-grid">
                      {/* Patient Name */}
                      <div className={`form-group ${errors.patientName ? 'error' : ''}`}>
                        <label htmlFor="modal-patientName">Patient Name</label>
                        <div className="input-wrap">
                          <FiUser className="input-icon" />
                          <input
                            id="modal-patientName"
                            type="text"
                            name="patientName"
                            value={form.patientName}
                            onChange={handleChange}
                            placeholder="Enter patient's full name"
                          />
                        </div>
                        {errors.patientName && <span className="error-msg">{errors.patientName}</span>}
                      </div>

                      {/* Phone Number */}
                      <div className={`form-group ${errors.phoneNumber ? 'error' : ''}`}>
                        <label htmlFor="modal-phoneNumber">Phone Number</label>
                        <div className="input-wrap">
                          <FiPhone className="input-icon" />
                          <input
                            id="modal-phoneNumber"
                            type="tel"
                            name="phoneNumber"
                            value={form.phoneNumber}
                            onChange={handleChange}
                            placeholder="+91 9876543210"
                          />
                        </div>
                        {errors.phoneNumber && <span className="error-msg">{errors.phoneNumber}</span>}
                      </div>

                      {/* Preferred Date */}
                      <div className={`form-group ${errors.preferredDate ? 'error' : ''}`}>
                        <label htmlFor="modal-preferredDate">Preferred Date</label>
                        <div className="input-wrap">
                          <FiCalendar className="input-icon" />
                          <input
                            id="modal-preferredDate"
                            type="date"
                            name="preferredDate"
                            min={minDate}
                            max={maxDate}
                            value={form.preferredDate}
                            onChange={handleChange}
                          />
                        </div>
                        <span className="field-hint">
                          {isSundayIso(form.preferredDate)
                            ? 'Sunday hours: 10:00 AM – 2:00 PM'
                            : 'Mon–Sat hours: 9:00 AM – 7:00 PM'}
                        </span>
                        {errors.preferredDate && <span className="error-msg">{errors.preferredDate}</span>}
                      </div>

                      {/* Preferred Time */}
                      <div className={`form-group ${errors.preferredTime ? 'error' : ''}`}>
                        <label htmlFor="modal-preferredTime">Preferred Time</label>
                        <div className="input-wrap">
                          <FiClock className="input-icon" />
                          <input
                            id="modal-preferredTime"
                            type="text"
                            name="preferredTime"
                            value={form.preferredTime}
                            onChange={handleChange}
                            placeholder="e.g. 10:30 AM"
                            maxLength={30}
                          />
                        </div>
                        {errors.preferredTime && <span className="error-msg">{errors.preferredTime}</span>}
                      </div>
                    </div>

                    {/* Quick Time Slots */}
                    <div className="modal-time-slots">
                      <span className="slots-label">Quick Time Slots:</span>
                      <div className="slots-list">
                        {timeOptions.map((slot) => (
                          <button
                            key={slot}
                            type="button"
                            className={`slot-chip ${form.preferredTime === slot ? 'active' : ''}`}
                            onClick={() => {
                              setForm((prev) => ({ ...prev, preferredTime: slot }));
                              if (errors.preferredTime) {
                                setErrors((prev) => ({ ...prev, preferredTime: '' }));
                              }
                            }}
                          >
                            {slot}
                          </button>
                        ))}
                      </div>
                    </div>

                    {/* Consent */}
                    <div className={`consent-box ${errors.consent ? 'error' : ''}`}>
                      <label className="consent-label">
                        <input
                          type="checkbox"
                          name="consent"
                          checked={form.consent}
                          onChange={handleChange}
                        />
                        <span>
                          I consent to share my name, contact number, and preferred appointment
                          date/time solely so Maa Meena Homeo Hall can contact me to confirm my
                          appointment.
                        </span>
                      </label>
                      {errors.consent && <span className="error-msg">{errors.consent}</span>}
                    </div>

                    {/* Actions */}
                    <div className="modal-actions">
                      <button type="button" className="btn btn-outline-green" onClick={handleClose}>
                        Cancel
                      </button>
                      <button type="submit" className="btn btn-primary">
                        Review Appointment
                      </button>
                    </div>
                  </motion.form>
                )}
              </AnimatePresence>
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
};

export default ContactModal;
