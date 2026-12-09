require('dotenv').config();
const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');
const contactRoutes = require('./routes/contact');
const chatRoutes = require('./routes/chat');
const appointmentRoutes = require('./routes/appointments');
const adminRoutes = require('./routes/admin');
const { isGeminiConfigured } = require('./services/geminiService');
const { isSheetsConfigured } = require('./services/sheetsService');
const { isAdminConfigured } = require('./middleware/adminAuth');

const app = express();
const PORT = process.env.PORT || 5000;

const defaultAllowedOrigins = [
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  'https://www.maameenahomeohall.online',
  'https://maameenahomeohall.online',
  'https://maaminahomeo.com',
  'https://www.maaminahomeo.com',
];

const configuredOrigins = (process.env.FRONTEND_URL || '')
  .split(',')
  .map((o) => o.trim().replace(/\/$/, ''))
  .filter(Boolean);

const allowedOrigins = new Set([...defaultAllowedOrigins, ...configuredOrigins]);

app.set('trust proxy', 1);

// Middleware
app.use(
  cors({
    origin(origin, callback) {
      // Allow same-origin / curl / server-to-server requests with no Origin header
      if (!origin) return callback(null, true);
      const normalized = origin.replace(/\/$/, '');
      if (allowedOrigins.has(normalized)) {
        return callback(null, true);
      }
      return callback(new Error('Not allowed by CORS'));
    },
    methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Shared-Secret'],
    credentials: true,
  })
);
app.use(express.json({ limit: '32kb' }));

app.get('/', (req, res) => {
  res.json({
    status: 'ok',
    service: 'Maa Meena Homeo Hall Backend API',
    health: '/api/health',
  });
});

// Routes
app.use('/api/contact', contactRoutes);
app.use('/api/chat', chatRoutes);
app.use('/api/appointments', appointmentRoutes);
app.use('/api/admin', adminRoutes);

app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    message: 'Maa Mina Homeo Hall API is running.',
    geminiConfigured: isGeminiConfigured(),
    sheetsConfigured: isSheetsConfigured(),
    adminConfigured: isAdminConfigured(),
    model: (process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite').trim(),
  });
});

app.use('/api', (req, res) => {
  res.status(404).json({
    success: false,
    code: 'ROUTE_NOT_FOUND',
    message: `API endpoint ${req.method} ${req.originalUrl} not found.`,
  });
});

function logStartupStatus() {
  console.log(
    `ℹ️   Config status — Gemini: ${isGeminiConfigured() ? 'configured' : 'MISSING GEMINI_API_KEY'}, Google Sheets: ${
      isSheetsConfigured() ? 'configured' : 'MISSING URL/SECRET'
    }, Model: ${(process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite').trim()}`
  );
}

function startServer() {
  const mongoUri = process.env.MONGO_URI;
  if (!mongoUri) {
    app.listen(PORT, () => {
      console.log(`🚀  Server running on http://localhost:${PORT} (without DB)`);
      logStartupStatus();
    });
    return;
  }

  mongoose
    .connect(mongoUri, { serverSelectionTimeoutMS: 3000 })
    .then(() => {
      console.log('✅  MongoDB connected');
      app.listen(PORT, () => {
        console.log(`🚀  Server running on http://localhost:${PORT}`);
        logStartupStatus();
      });
    })
    .catch((err) => {
      console.error('❌  MongoDB connection error:', err.message);
      // Start server even without MongoDB for demo/chatbot purposes
      app.listen(PORT, () => {
        console.log(`🚀  Server running on http://localhost:${PORT} (without DB)`);
        logStartupStatus();
      });
    });
}

if (require.main === module) {
  startServer();
}

module.exports = app;
