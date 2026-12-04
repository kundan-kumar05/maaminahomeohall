import { useState, useRef, useEffect } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import {
  FiMessageSquare,
  FiX,
  FiSend,
  FiTrash2,
  FiMaximize2,
  FiMinimize2,
  FiCalendar,
  FiCheckCircle,
  FiAlertCircle,
} from 'react-icons/fi';
import { FaUserMd } from 'react-icons/fa';
import logo from '../assets/logo.png';
import {
  sendChatMessage,
  fetchChatSession,
  resetChatSession,
} from '../services/api';
import './ClinicChatbot.css';

const SESSION_STORAGE_KEY = 'maya_clinic_session_id';

const SUGGESTED_QUESTIONS = [
  'What are your clinic timings?',
  'Where is your clinic located?',
  'What services do you provide?',
  'How can I book an appointment?',
  'How can I contact the clinic?',
];

const TIME_SLOTS_WEEKDAY = ['10:00 AM', '12:00 PM', '04:00 PM', '06:00 PM'];
const TIME_SLOTS_SUNDAY = ['10:30 AM', '12:00 PM', '01:00 PM'];

const STATES = {
  IDLE: 'IDLE',
  AWAITING_CONSENT: 'AWAITING_CONSENT',
  AWAITING_NAME: 'AWAITING_NAME',
  AWAITING_PHONE: 'AWAITING_PHONE',
  AWAITING_DATE: 'AWAITING_DATE',
  AWAITING_TIME: 'AWAITING_TIME',
  AWAITING_FINAL_CONFIRMATION: 'AWAITING_FINAL_CONFIRMATION',
  SUBMITTING_APPOINTMENT: 'SUBMITTING_APPOINTMENT',
  COMPLETED: 'COMPLETED',
  CANCELLED: 'CANCELLED',
};

const createWelcomeMessage = () => ({
  id: 'welcome',
  role: 'model',
  text:
    'Namaste! I am Maya, your virtual receptionist at Maa Meena Homeo Hall.\n\n' +
    'Ask me in English or हिंदी about our clinic timings, location, doctors, homeopathic treatments, or let me know if you would like to request an appointment.',
  timestamp: formatTime(),
});

function formatTime(date = new Date()) {
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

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

function getStoredSessionId() {
  try {
    return window.localStorage.getItem(SESSION_STORAGE_KEY) || '';
  } catch {
    return '';
  }
}

function storeSessionId(sessionId) {
  if (!sessionId) return;
  try {
    window.localStorage.setItem(SESSION_STORAGE_KEY, sessionId);
  } catch {
    // Ignore storage quota / privacy mode restrictions
  }
}

const ClinicChatbot = () => {
  const [isOpen, setIsOpen] = useState(false);
  const [isExpanded, setIsExpanded] = useState(false);
  const [sessionId, setSessionId] = useState(() => getStoredSessionId());
  const [chatState, setChatState] = useState(STATES.IDLE);
  const [booking, setBooking] = useState({
    consent: false,
    patientName: '',
    phoneNumber: '',
    preferredDate: '',
    preferredTime: '',
    bookingId: '',
  });
  const [messages, setMessages] = useState([createWelcomeMessage()]);
  const [input, setInput] = useState('');
  const [isTyping, setIsTyping] = useState(false);
  const [customDate, setCustomDate] = useState(getLocalIsoDate(1));

  const messagesEndRef = useRef(null);
  const inputRef = useRef(null);

  // Restore session across browser refreshes
  useEffect(() => {
    const savedId = getStoredSessionId();
    if (!savedId) return;

    let active = true;
    fetchChatSession(savedId)
      .then((res) => {
        if (!active || !res?.data?.success) return;
        setSessionId(res.data.sessionId);
        setChatState(res.data.state || STATES.IDLE);
        if (res.data.booking) {
          setBooking(res.data.booking);
        }
        if (Array.isArray(res.data.history) && res.data.history.length > 0) {
          const restored = res.data.history.map((item, idx) => ({
            id: `restored-${idx}-${item.role}`,
            role: item.role,
            text: item.text,
            variant: item.variant || null,
            timestamp: item.timestamp || formatTime(),
          }));
          setMessages([createWelcomeMessage(), ...restored]);
        }
      })
      .catch(() => {
        // Session expired or not found on backend; a fresh sessionId will be assigned on next message
      });

    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, isTyping, chatState]);

  useEffect(() => {
    if (isOpen) {
      const timer = setTimeout(() => inputRef.current?.focus(), 220);
      return () => clearTimeout(timer);
    }
    return undefined;
  }, [isOpen]);

  const appendMessage = (role, text, extra = {}) => {
    setMessages((prev) => [
      ...prev,
      {
        id: `${role}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        role,
        text,
        timestamp: formatTime(),
        ...extra,
      },
    ]);
  };

  const handleClearConversation = async () => {
    setMessages([createWelcomeMessage()]);
    setChatState(STATES.IDLE);
    setBooking({
      consent: false,
      patientName: '',
      phoneNumber: '',
      preferredDate: '',
      preferredTime: '',
      bookingId: '',
    });
    setInput('');
    setIsTyping(false);

    try {
      const res = await resetChatSession(sessionId || undefined);
      if (res?.data?.sessionId) {
        setSessionId(res.data.sessionId);
        storeSessionId(res.data.sessionId);
      }
    } catch {
      // If backend reset fails, clear local sessionId so next turn starts fresh
      setSessionId('');
      try {
        window.localStorage.removeItem(SESSION_STORAGE_KEY);
      } catch {
        // ignore
      }
    }
  };

  const sendMessage = async (rawText) => {
    const trimmed = (rawText ?? input).trim();
    if (!trimmed || isTyping || chatState === STATES.SUBMITTING_APPOINTMENT) return;

    setInput('');
    appendMessage('user', trimmed);
    setIsTyping(true);

    try {
      const response = await sendChatMessage({
        sessionId: sessionId || undefined,
        message: trimmed,
      });

      const data = response?.data;
      if (data?.sessionId && data.sessionId !== sessionId) {
        setSessionId(data.sessionId);
        storeSessionId(data.sessionId);
      }
      if (data?.state) {
        setChatState(data.state);
      }
      if (data?.booking) {
        setBooking(data.booking);
      }

      appendMessage('model', data?.reply || 'How may I help you today?', {
        variant: data?.variant || undefined,
      });
    } catch (err) {
      const status = err?.response?.status;
      const code = err?.response?.data?.code;
      const serverMessage = err?.response?.data?.message;

      if (import.meta.env.DEV) {
        console.error('[ClinicChatbot] /api/chat failed:', {
          status: status || 'NETWORK_ERROR',
          code: code || err?.code,
          message: serverMessage || err?.message,
        });
      }

      const devDiagnostic =
        import.meta.env.DEV && !serverMessage
          ? ` (${status ? `HTTP ${status}` : err?.code || 'Backend unreachable on port 5000'})`
          : '';

      const fallbackMessage = serverMessage
        ? `${serverMessage}${import.meta.env.DEV && code ? ` [${code}]` : ''}`
        : `Sorry, I am unable to connect to the assistant right now.${devDiagnostic} Please try again shortly or call +91 9135363590.`;

      appendMessage('model', fallbackMessage, { variant: 'error' });
    } finally {
      setIsTyping(false);
    }
  };

  const handleKeyDown = (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      sendMessage();
    }
  };

  const showQuickBookAction =
    (chatState === STATES.IDLE || chatState === STATES.CANCELLED || chatState === STATES.COMPLETED) &&
    messages.length > 1 &&
    messages[messages.length - 1]?.role === 'model';

  const timeOptions = isSundayIso(booking.preferredDate)
    ? TIME_SLOTS_SUNDAY
    : TIME_SLOTS_WEEKDAY;

  return (
    <div className="clinic-chatbot-root">
      <AnimatePresence>
        {isOpen && (
          <motion.section
            className={`chatbot-window ${isExpanded ? 'expanded' : ''}`}
            initial={{ opacity: 0, y: 24, scale: 0.94 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 20, scale: 0.94 }}
            transition={{ duration: 0.22, ease: 'easeOut' }}
            aria-label="Maya — Maa Meena Homeo Hall AI Receptionist"
          >
            {/* Header */}
            <header className="chatbot-header">
              <div className="chatbot-header-brand">
                <div className="chatbot-avatar-badge">
                  <img src={logo} alt="Maa Meena Homeo Hall" />
                  <span className="chatbot-online-dot" aria-hidden="true" />
                </div>
                <div>
                  <h3>Maya · Maa Meena Homeo Hall</h3>
                  <p>AI Virtual Receptionist · English / हिंदी</p>
                </div>
              </div>

              <div className="chatbot-header-actions">
                <button
                  type="button"
                  className="chatbot-icon-btn"
                  onClick={handleClearConversation}
                  title="Clear conversation"
                  aria-label="Clear conversation"
                >
                  <FiTrash2 />
                </button>
                <button
                  type="button"
                  className="chatbot-icon-btn chatbot-expand-btn"
                  onClick={() => setIsExpanded((prev) => !prev)}
                  title={isExpanded ? 'Compact view' : 'Expand view'}
                  aria-label={isExpanded ? 'Compact view' : 'Expand view'}
                >
                  {isExpanded ? <FiMinimize2 /> : <FiMaximize2 />}
                </button>
                <button
                  type="button"
                  className="chatbot-icon-btn"
                  onClick={() => setIsOpen(false)}
                  title="Close chat"
                  aria-label="Close chat"
                >
                  <FiX />
                </button>
              </div>
            </header>

            {/* Messages */}
            <div className="chatbot-messages" role="log" aria-live="polite">
              {messages.map((msg) => (
                <div
                  key={msg.id}
                  className={`chatbot-msg-row ${msg.role === 'user' ? 'user' : 'bot'}`}
                >
                  {msg.role === 'model' && (
                    <div className="chatbot-msg-avatar" aria-hidden="true">
                      <FaUserMd />
                    </div>
                  )}
                  <div
                    className={`chatbot-bubble ${msg.role === 'user' ? 'user' : 'bot'} ${
                      msg.variant ? `variant-${msg.variant}` : ''
                    }`}
                  >
                    {msg.variant === 'success' && (
                      <div className="bubble-status success">
                        <FiCheckCircle /> Appointment Request Saved (Pending)
                      </div>
                    )}
                    {msg.variant === 'error' && (
                      <div className="bubble-status error">
                        <FiAlertCircle /> Notice
                      </div>
                    )}
                    <p className="chatbot-bubble-text">{msg.text}</p>
                    <span className="chatbot-bubble-time">{msg.timestamp}</span>
                  </div>
                </div>
              ))}

              {/* Typing indicator */}
              {isTyping && (
                <div className="chatbot-msg-row bot">
                  <div className="chatbot-msg-avatar" aria-hidden="true">
                    <FaUserMd />
                  </div>
                  <div className="chatbot-bubble bot typing-bubble" aria-label="Assistant is typing">
                    <span className="typing-dot" />
                    <span className="typing-dot" />
                    <span className="typing-dot" />
                  </div>
                </div>
              )}

              {/* Contextual Interactive Controls driven by Backend State */}
              {!isTyping && chatState === STATES.AWAITING_CONSENT && (
                <div className="chatbot-quick-actions">
                  <button
                    type="button"
                    className="quick-action-btn primary"
                    onClick={() => sendMessage('Yes, I consent')}
                  >
                    Yes, I consent
                  </button>
                  <button
                    type="button"
                    className="quick-action-btn secondary"
                    onClick={() => sendMessage('No')}
                  >
                    No, cancel
                  </button>
                </div>
              )}

              {!isTyping && chatState === STATES.AWAITING_DATE && (
                <div className="chatbot-date-picker-box">
                  <div className="chatbot-quick-actions">
                    <button
                      type="button"
                      className="quick-action-btn primary"
                      onClick={() => sendMessage(getLocalIsoDate(0))}
                    >
                      Today ({getLocalIsoDate(0)})
                    </button>
                    <button
                      type="button"
                      className="quick-action-btn secondary"
                      onClick={() => sendMessage(getLocalIsoDate(1))}
                    >
                      Tomorrow ({getLocalIsoDate(1)})
                    </button>
                  </div>
                  <div className="chatbot-date-row">
                    <input
                      type="date"
                      min={getLocalIsoDate(0)}
                      max={getLocalIsoDate(90)}
                      value={customDate}
                      onChange={(e) => setCustomDate(e.target.value)}
                      aria-label="Pick preferred appointment date"
                    />
                    <button
                      type="button"
                      className="quick-action-btn primary"
                      onClick={() => customDate && sendMessage(customDate)}
                    >
                      Use Date
                    </button>
                  </div>
                </div>
              )}

              {!isTyping && chatState === STATES.AWAITING_TIME && (
                <div className="chatbot-quick-actions">
                  {timeOptions.map((slot) => (
                    <button
                      key={slot}
                      type="button"
                      className="quick-action-btn secondary"
                      onClick={() => sendMessage(slot)}
                    >
                      {slot}
                    </button>
                  ))}
                </div>
              )}

              {!isTyping && chatState === STATES.AWAITING_FINAL_CONFIRMATION && (
                <div className="chatbot-quick-actions">
                  <button
                    type="button"
                    className="quick-action-btn primary"
                    onClick={() => sendMessage('Yes')}
                  >
                    Yes, Submit
                  </button>
                  <button
                    type="button"
                    className="quick-action-btn secondary"
                    onClick={() => sendMessage('Edit details')}
                  >
                    Edit Details
                  </button>
                  <button
                    type="button"
                    className="quick-action-btn danger"
                    onClick={() => sendMessage('No')}
                  >
                    No, Cancel
                  </button>
                </div>
              )}

              {/* Suggested questions (shown on fresh chat) */}
              {chatState === STATES.IDLE && messages.length <= 2 && (
                <div className="chatbot-suggestions">
                  <p className="suggestions-label">Suggested questions</p>
                  <div className="suggestions-list">
                    {SUGGESTED_QUESTIONS.map((q) => (
                      <button
                        key={q}
                        type="button"
                        className="suggestion-chip"
                        onClick={() => sendMessage(q)}
                      >
                        {q}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {showQuickBookAction && (
                <div className="chatbot-book-bar">
                  <button
                    type="button"
                    className="book-inline-btn"
                    onClick={() => sendMessage('I want to book an appointment')}
                  >
                    <FiCalendar /> Request Appointment
                  </button>
                </div>
              )}

              <div ref={messagesEndRef} />
            </div>

            {/* Disclaimer */}
            <div className="chatbot-disclaimer">
              Maya · Virtual receptionist only · Consult Dr. Birju Kumar or Dr. Radha Kumari for medical diagnosis.
            </div>

            {/* Input */}
            <form
              className="chatbot-input-bar"
              onSubmit={(e) => {
                e.preventDefault();
                sendMessage();
              }}
            >
              <input
                ref={inputRef}
                type="text"
                value={input}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={handleKeyDown}
                placeholder={
                  chatState === STATES.IDLE
                    ? 'Ask Maya in English or हिंदी...'
                    : 'Type your response...'
                }
                maxLength={1000}
                disabled={isTyping || chatState === STATES.SUBMITTING_APPOINTMENT}
                aria-label="Chat message input"
              />
              <button
                type="submit"
                className="chatbot-send-btn"
                disabled={!input.trim() || isTyping || chatState === STATES.SUBMITTING_APPOINTMENT}
                aria-label="Send message"
              >
                <FiSend />
              </button>
            </form>
          </motion.section>
        )}
      </AnimatePresence>

      {/* Floating Launcher Button */}
      <motion.button
        type="button"
        className={`chatbot-launcher ${isOpen ? 'open' : ''}`}
        onClick={() => setIsOpen((prev) => !prev)}
        whileHover={{ scale: 1.06 }}
        whileTap={{ scale: 0.94 }}
        aria-label={isOpen ? 'Close Maya AI receptionist' : 'Chat with Maya AI receptionist'}
        aria-expanded={isOpen}
      >
        <span className="chatbot-launcher-tooltip">
          {isOpen ? 'Close Maya' : 'Ask Maya · AI Receptionist'}
        </span>
        {isOpen ? <FiX /> : <FiMessageSquare />}
      </motion.button>
    </div>
  );
};

export default ClinicChatbot;
