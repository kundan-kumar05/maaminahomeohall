import axios from 'axios';

const resolveBaseUrl = () => {
  if (import.meta.env.VITE_API_URL) {
    return import.meta.env.VITE_API_URL;
  }
  return '/api';
};

const api = axios.create({
  baseURL: resolveBaseUrl(),
  headers: { 'Content-Type': 'application/json' },
  timeout: 45000,
});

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
