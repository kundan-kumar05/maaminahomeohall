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
  timeout: 20000,
});

export const submitContact = (data) => api.post('/contact', data);
export const sendChatMessage = (data) => api.post('/chat', data);
export const fetchChatSession = (sessionId) => api.get(`/chat/session/${encodeURIComponent(sessionId)}`);
export const resetChatSession = (sessionId) => api.post('/chat/reset', { sessionId });
export const submitChatbotAppointment = (data) => api.post('/appointments', data);

export default api;
