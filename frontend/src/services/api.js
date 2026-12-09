import axios from 'axios';

export const resolveBaseUrl = () => {
  const raw = (import.meta.env.VITE_API_URL || '').trim();
  const isProdNonLocal =
    import.meta.env.PROD &&
    typeof window !== 'undefined' &&
    !['localhost', '127.0.0.1'].includes(window.location.hostname);

  if (raw) {
    // Prevent accidental localhost URL baked into a live domain build
    if (isProdNonLocal && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?/i.test(raw)) {
      console.error(
        '[API Config] Ignoring localhost VITE_API_URL in production. Configure VITE_API_URL in Netlify environment variables.'
      );
      return '/api';
    }
    const clean = raw.replace(/\/+$/, '');
    return clean.endsWith('/api') ? clean : `${clean}/api`;
  }

  return '/api';
};

const api = axios.create({
  baseURL: resolveBaseUrl(),
  headers: { 'Content-Type': 'application/json' },
  timeout: 60000,
});

// Guard against SPA HTML fallback (e.g., Netlify returning index.html on /api/* when backend URL is missing)
api.interceptors.response.use(
  (response) => {
    const contentType = String(response?.headers?.['content-type'] || '').toLowerCase();
    const isHtmlBody =
      typeof response?.data === 'string' && /^\s*</.test(response.data);

    if (contentType.includes('text/html') || isHtmlBody) {
      const err = new Error(
        'Backend API returned HTML instead of JSON. Ensure VITE_API_URL in Netlify points to your deployed Express backend (/api).'
      );
      err.response = {
        status: 502,
        data: {
          success: false,
          code: 'BACKEND_URL_NOT_CONFIGURED',
          message:
            'Backend server URL is not configured for production. Please set VITE_API_URL on Netlify to your live Express backend URL.',
        },
      };
      return Promise.reject(err);
    }
    return response;
  },
  (error) => Promise.reject(error)
);

const adminHeaders = (token) => ({
  headers: {
    Authorization: `Bearer ${token}`,
  },
});

export const submitContact = (data) => api.post('/contact', data);
export const sendChatMessage = (data) => api.post('/chat', data);
export const fetchChatSession = (sessionId) => api.get(`/chat/session/${encodeURIComponent(sessionId)}`);
export const resetChatSession = (sessionId) => api.post('/chat/reset', { sessionId });
export const submitChatbotAppointment = (data) => api.post('/appointments', data);

// Clinic Admin API
export const adminLogin = (credentials) => api.post('/admin/login', credentials);
export const fetchAdminMe = (token) => api.get('/admin/me', adminHeaders(token));
export const fetchAdminAppointments = (token, status = 'All') =>
  api.get('/admin/appointments', {
    ...adminHeaders(token),
    params: status && status !== 'All' ? { status } : {},
  });
export const updateAdminAppointmentStatus = (token, bookingId, payload) =>
  api.patch(
    `/admin/appointments/${encodeURIComponent(bookingId)}/status`,
    payload,
    adminHeaders(token)
  );

export default api;
