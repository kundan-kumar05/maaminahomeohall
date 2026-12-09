import { useState, useEffect, useMemo, useCallback } from 'react';
import { Link } from 'react-router-dom';
import {
  FiLock,
  FiUser,
  FiEye,
  FiEyeOff,
  FiRefreshCw,
  FiLogOut,
  FiCheck,
  FiX,
  FiCalendar,
  FiClock,
  FiInfo,
  FiSearch,
  FiArrowLeft,
  FiPhone,
  FiAlertCircle,
  FiCheckCircle,
} from 'react-icons/fi';
import logo from '../assets/logo.png';
import {
  adminLogin,
  fetchAdminMe,
  fetchAdminAppointments,
  updateAdminAppointmentStatus,
} from '../services/api';
import './AdminDashboard.css';

const ADMIN_TOKEN_KEY = 'maya_clinic_admin_token';

const FILTER_TABS = [
  { key: 'All', label: 'All Appointments', countKey: 'all' },
  { key: 'Pending', label: 'Pending', countKey: 'Pending' },
  { key: 'Confirmed', label: 'Confirmed', countKey: 'Confirmed' },
  { key: 'Rejected', label: 'Rejected', countKey: 'Rejected' },
  { key: 'Rescheduled', label: 'Rescheduled', countKey: 'Rescheduled' },
];

const QUICK_TIMES = ['10:00 AM', '11:30 AM', '01:00 PM', '04:00 PM', '05:30 PM', '06:30 PM'];

function getTodayIso() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function getStoredToken() {
  try {
    return window.sessionStorage.getItem(ADMIN_TOKEN_KEY) || '';
  } catch {
    return '';
  }
}

function saveStoredToken(token) {
  try {
    if (token) window.sessionStorage.setItem(ADMIN_TOKEN_KEY, token);
    else window.sessionStorage.removeItem(ADMIN_TOKEN_KEY);
  } catch {
    // Ignore storage errors
  }
}

const AdminDashboard = () => {
  const [token, setToken] = useState(() => getStoredToken());
  const [adminUser, setAdminUser] = useState(null);
  const [checkingSession, setCheckingSession] = useState(() => Boolean(getStoredToken()));

  // Login form state
  const [username, setUsername] = useState('admin');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [loginLoading, setLoginLoading] = useState(false);
  const [loginError, setLoginError] = useState('');

  // Appointments state
  const [appointments, setAppointments] = useState([]);
  const [counts, setCounts] = useState({
    all: 0,
    Pending: 0,
    Confirmed: 0,
    Rejected: 0,
    Rescheduled: 0,
  });
  const [activeFilter, setActiveFilter] = useState('All');
  const [searchQuery, setSearchQuery] = useState('');
  const [loadingList, setLoadingList] = useState(false);
  const [busyBookingId, setBusyBookingId] = useState('');
  const [banner, setBanner] = useState(null);

  // Modals
  const [selectedDetails, setSelectedDetails] = useState(null);
  const [rescheduleTarget, setRescheduleTarget] = useState(null);
  const [rescheduleDate, setRescheduleDate] = useState(getTodayIso());
  const [rescheduleTime, setRescheduleTime] = useState('10:30 AM');

  const handleLogout = useCallback(() => {
    saveStoredToken('');
    setToken('');
    setAdminUser(null);
    setAppointments([]);
    setBanner(null);
  }, []);

  const loadAppointments = useCallback(
    async (authToken = token) => {
      if (!authToken) return;
      setLoadingList(true);
      try {
        const res = await fetchAdminAppointments(authToken, 'All');
        if (!res?.data?.success || !Array.isArray(res?.data?.appointments)) {
          throw new Error('Unexpected response format from backend appointments API.');
        }
        setAppointments(res.data.appointments);
        if (res.data.counts) {
          setCounts(res.data.counts);
        }
      } catch (err) {
        if (err?.response?.status === 401) {
          handleLogout();
          setLoginError('Your session expired. Please sign in again.');
          return;
        }
        setBanner({
          type: 'error',
          text:
            err?.response?.data?.message ||
            'Could not load appointments from Google Sheets. Please try refreshing.',
        });
      } finally {
        setLoadingList(false);
      }
    },
    [token, handleLogout]
  );

  // Verify existing session token on mount
  useEffect(() => {
    if (!token) {
      setCheckingSession(false);
      return;
    }

    let mounted = true;
    fetchAdminMe(token)
      .then((res) => {
        if (!mounted) return;
        if (!res?.data?.success || !res?.data?.user) {
          handleLogout();
          setLoginError('Backend session verification failed. Check production API configuration.');
          return;
        }
        setAdminUser(res.data.user);
        loadAppointments(token);
      })
      .catch(() => {
        if (!mounted) return;
        handleLogout();
      })
      .finally(() => {
        if (mounted) setCheckingSession(false);
      });

    return () => {
      mounted = false;
    };
  }, [token, handleLogout, loadAppointments]);

  const handleLoginSubmit = async (e) => {
    e.preventDefault();
    setLoginError('');
    if (!username.trim() || !password) {
      setLoginError('Please enter your username and password.');
      return;
    }

    setLoginLoading(true);
    try {
      const res = await adminLogin({ username: username.trim(), password });
      const newToken = res?.data?.token;
      if (!newToken) {
        throw new Error('Missing auth token.');
      }
      saveStoredToken(newToken);
      setToken(newToken);
      setAdminUser(res?.data?.user || { username: username.trim() });
      setPassword('');
    } catch (err) {
      setLoginError(
        err?.response?.data?.message || 'Unable to sign in right now. Check backend status.'
      );
    } finally {
      setLoginLoading(false);
    }
  };

  const handleStatusUpdate = async (bookingId, status, extra = {}) => {
    setBusyBookingId(bookingId);
    setBanner(null);

    try {
      const res = await updateAdminAppointmentStatus(token, bookingId, {
        status,
        ...extra,
      });

      const updated = res?.data?.appointment;
      if (updated) {
        setAppointments((prev) => {
          const next = prev.map((item) =>
            item.bookingId === bookingId ? { ...item, ...updated } : item
          );
          const nextCounts = {
            all: next.length,
            Pending: next.filter((a) => a.status === 'Pending').length,
            Confirmed: next.filter((a) => a.status === 'Confirmed').length,
            Rejected: next.filter((a) => a.status === 'Rejected').length,
            Rescheduled: next.filter((a) => a.status === 'Rescheduled').length,
          };
          setCounts(nextCounts);
          return next;
        });

        if (selectedDetails?.bookingId === bookingId) {
          setSelectedDetails((prev) => ({ ...prev, ...updated }));
        }
      }

      setBanner({
        type: 'success',
        text: `Appointment ${bookingId} updated to ${status}.`,
      });
      setRescheduleTarget(null);
    } catch (err) {
      if (err?.response?.status === 401) {
        handleLogout();
        setLoginError('Your session expired. Please sign in again.');
        return;
      }
      setBanner({
        type: 'error',
        text: err?.response?.data?.message || `Failed to update ${bookingId}.`,
      });
    } finally {
      setBusyBookingId('');
    }
  };

  const openRescheduleModal = (appt) => {
    setRescheduleTarget(appt);
    const currentValidDate =
      appt.appointmentDate && appt.appointmentDate >= getTodayIso()
        ? appt.appointmentDate
        : getTodayIso();
    setRescheduleDate(currentValidDate);
    setRescheduleTime(appt.preferredTime || '10:30 AM');
  };

  const handleRescheduleSubmit = async (e) => {
    e.preventDefault();
    if (!rescheduleTarget) return;
    await handleStatusUpdate(rescheduleTarget.bookingId, 'Rescheduled', {
      appointmentDate: rescheduleDate,
      preferredTime: rescheduleTime,
    });
  };

  const visibleAppointments = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return appointments.filter((appt) => {
      if (activeFilter !== 'All' && appt.status !== activeFilter) {
        return false;
      }
      if (!q) return true;
      return (
        appt.bookingId.toLowerCase().includes(q) ||
        appt.patientName.toLowerCase().includes(q) ||
        appt.phoneNumber.toLowerCase().includes(q)
      );
    });
  }, [appointments, activeFilter, searchQuery]);

  if (checkingSession) {
    return (
      <div className="admin-auth-page">
        <div className="admin-login-card">
          <img src={logo} alt="Maa Meena Homeo Hall" className="admin-login-logo" />
          <p className="admin-checking-text">Verifying clinic staff session...</p>
        </div>
      </div>
    );
  }

  if (!adminUser) {
    return (
      <div className="admin-auth-page">
        <div className="admin-login-card">
          <img src={logo} alt="Maa Meena Homeo Hall" className="admin-login-logo" />
          <h1>Clinic Admin Portal</h1>
          <p className="admin-login-sub">
            Maa Meena Homeo Hall · Authorized Staff Sign In
          </p>

          {loginError && (
            <div className="admin-alert error" role="alert">
              <FiAlertCircle />
              <span>{loginError}</span>
            </div>
          )}

          <form className="admin-login-form" onSubmit={handleLoginSubmit}>
            <label className="admin-field">
              <span>Staff Username</span>
              <div className="admin-input-wrap">
                <FiUser className="input-icon" />
                <input
                  type="text"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  autoComplete="username"
                  placeholder="Enter staff username"
                  required
                />
              </div>
            </label>

            <label className="admin-field">
              <span>Password</span>
              <div className="admin-input-wrap">
                <FiLock className="input-icon" />
                <input
                  type={showPassword ? 'text' : 'password'}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  autoComplete="current-password"
                  placeholder="Enter admin password"
                  required
                />
                <button
                  type="button"
                  className="pw-toggle"
                  onClick={() => setShowPassword((prev) => !prev)}
                  aria-label={showPassword ? 'Hide password' : 'Show password'}
                >
                  {showPassword ? <FiEyeOff /> : <FiEye />}
                </button>
              </div>
            </label>

            <button
              type="submit"
              className="btn btn-primary admin-login-btn"
              disabled={loginLoading}
            >
              {loginLoading ? 'Signing in...' : 'Sign In to Dashboard'}
            </button>
          </form>

          <Link to="/" className="admin-back-link">
            <FiArrowLeft /> Back to Maa Meena Homeo Hall Website
          </Link>
        </div>
      </div>
    );
  }

  return (
    <div className="admin-dashboard-page">
      {/* Top Bar */}
      <header className="admin-topbar">
        <div className="container admin-topbar-inner">
          <div className="admin-brand">
            <img src={logo} alt="Maa Meena Homeo Hall" className="admin-topbar-logo" />
            <div>
              <h1>Appointment Admin Panel</h1>
              <p>Maa Meena Homeo Hall · Signed in as {adminUser.username}</p>
            </div>
          </div>

          <div className="admin-topbar-actions">
            <button
              type="button"
              className="admin-btn-outline"
              onClick={() => loadAppointments(token)}
              disabled={loadingList}
            >
              <FiRefreshCw className={loadingList ? 'spin' : ''} />
              {loadingList ? 'Refreshing...' : 'Refresh'}
            </button>
            <Link to="/" className="admin-btn-outline">
              <FiArrowLeft /> Public Site
            </Link>
            <button type="button" className="admin-btn-danger" onClick={handleLogout}>
              <FiLogOut /> Logout
            </button>
          </div>
        </div>
      </header>

      <main className="container admin-main">
        {banner && (
          <div className={`admin-alert ${banner.type}`} role="status">
            {banner.type === 'success' ? <FiCheckCircle /> : <FiAlertCircle />}
            <span>{banner.text}</span>
            <button
              type="button"
              className="alert-close"
              onClick={() => setBanner(null)}
              aria-label="Dismiss notice"
            >
              <FiX />
            </button>
          </div>
        )}

        {/* Filter Tabs with Counts */}
        <section className="admin-filters-grid" aria-label="Appointment status filters">
          {FILTER_TABS.map((tab) => (
            <button
              key={tab.key}
              type="button"
              className={`admin-stat-card ${activeFilter === tab.key ? 'active' : ''} status-${tab.key.toLowerCase()}`}
              onClick={() => setActiveFilter(tab.key)}
            >
              <span className="stat-card-label">{tab.label}</span>
              <span className="stat-card-count">{counts[tab.countKey] ?? 0}</span>
            </button>
          ))}
        </section>

        {/* Search & Count Header */}
        <section className="admin-toolbar">
          <div className="admin-search-box">
            <FiSearch />
            <input
              type="search"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search by Booking ID, Patient Name, or Phone Number..."
              aria-label="Search appointments"
            />
          </div>
          <p className="admin-showing-count">
            Showing <strong>{visibleAppointments.length}</strong> of{' '}
            <strong>{counts.all}</strong> appointments
          </p>
        </section>

        {/* Appointments Table */}
        <section className="admin-table-card">
          {loadingList && appointments.length === 0 ? (
            <div className="admin-empty-state">Loading appointments from Google Sheets...</div>
          ) : visibleAppointments.length === 0 ? (
            <div className="admin-empty-state">
              No appointments match the selected filter.
            </div>
          ) : (
            <div className="admin-table-scroll">
              <table className="admin-table">
                <thead>
                  <tr>
                    <th>Booking ID</th>
                    <th>Booking Date</th>
                    <th>Patient Name</th>
                    <th>Phone Number</th>
                    <th>Preferred Date</th>
                    <th>Preferred Time</th>
                    <th>Status</th>
                    <th>Source</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {visibleAppointments.map((appt) => {
                    const isBusy = busyBookingId === appt.bookingId;
                    return (
                      <tr key={appt.bookingId}>
                        <td className="mono-id">{appt.bookingId}</td>
                        <td className="muted-cell">{appt.bookingDate || '—'}</td>
                        <td className="patient-cell">{appt.patientName}</td>
                        <td>
                          <a href={`tel:${appt.phoneNumber}`} className="phone-link">
                            {appt.phoneNumber}
                          </a>
                        </td>
                        <td>{appt.appointmentDate}</td>
                        <td>{appt.preferredTime}</td>
                        <td>
                          <span className={`status-pill ${appt.status.toLowerCase()}`}>
                            {appt.status}
                          </span>
                        </td>
                        <td className="muted-cell">{appt.source}</td>
                        <td>
                          <div className="row-actions">
                            <button
                              type="button"
                              className="action-btn confirm"
                              disabled={isBusy || appt.status === 'Confirmed'}
                              onClick={() => handleStatusUpdate(appt.bookingId, 'Confirmed')}
                              title="Confirm Appointment"
                            >
                              <FiCheck /> Confirm
                            </button>
                            <button
                              type="button"
                              className="action-btn reject"
                              disabled={isBusy || appt.status === 'Rejected'}
                              onClick={() => handleStatusUpdate(appt.bookingId, 'Rejected')}
                              title="Reject Appointment"
                            >
                              <FiX /> Reject
                            </button>
                            <button
                              type="button"
                              className="action-btn reschedule"
                              disabled={isBusy}
                              onClick={() => openRescheduleModal(appt)}
                              title="Reschedule Appointment"
                            >
                              <FiCalendar /> Reschedule
                            </button>
                            <button
                              type="button"
                              className="action-btn details"
                              onClick={() => setSelectedDetails(appt)}
                              title="View Details"
                            >
                              <FiInfo /> Details
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </main>

      {/* View Details Modal */}
      {selectedDetails && (
        <div
          className="admin-modal-backdrop"
          onClick={() => setSelectedDetails(null)}
          role="dialog"
          aria-modal="true"
          aria-label="Appointment details"
        >
          <div className="admin-modal" onClick={(e) => e.stopPropagation()}>
            <div className="admin-modal-header">
              <h2>Appointment Details</h2>
              <button
                type="button"
                className="modal-close-btn"
                onClick={() => setSelectedDetails(null)}
                aria-label="Close modal"
              >
                <FiX />
              </button>
            </div>
            <div className="details-grid">
              <div className="detail-item">
                <span>Booking ID</span>
                <strong className="mono-id">{selectedDetails.bookingId}</strong>
              </div>
              <div className="detail-item">
                <span>Status</span>
                <span className={`status-pill ${selectedDetails.status.toLowerCase()}`}>
                  {selectedDetails.status}
                </span>
              </div>
              <div className="detail-item">
                <span>Patient Name</span>
                <strong>{selectedDetails.patientName}</strong>
              </div>
              <div className="detail-item">
                <span>Phone Number</span>
                <a href={`tel:${selectedDetails.phoneNumber}`} className="phone-link">
                  <FiPhone /> {selectedDetails.phoneNumber}
                </a>
              </div>
              <div className="detail-item">
                <span>Preferred Date</span>
                <strong>{selectedDetails.appointmentDate}</strong>
              </div>
              <div className="detail-item">
                <span>Preferred Time</span>
                <strong>{selectedDetails.preferredTime}</strong>
              </div>
              <div className="detail-item">
                <span>Booking Date</span>
                <strong>{selectedDetails.bookingDate || '—'}</strong>
              </div>
              <div className="detail-item">
                <span>Source</span>
                <strong>{selectedDetails.source}</strong>
              </div>
            </div>
            <div className="admin-modal-footer">
              <button
                type="button"
                className="action-btn confirm"
                disabled={busyBookingId === selectedDetails.bookingId || selectedDetails.status === 'Confirmed'}
                onClick={() => handleStatusUpdate(selectedDetails.bookingId, 'Confirmed')}
              >
                <FiCheck /> Confirm
              </button>
              <button
                type="button"
                className="action-btn reject"
                disabled={busyBookingId === selectedDetails.bookingId || selectedDetails.status === 'Rejected'}
                onClick={() => handleStatusUpdate(selectedDetails.bookingId, 'Rejected')}
              >
                <FiX /> Reject
              </button>
              <button
                type="button"
                className="action-btn reschedule"
                onClick={() => {
                  const target = selectedDetails;
                  setSelectedDetails(null);
                  openRescheduleModal(target);
                }}
              >
                <FiCalendar /> Reschedule
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Reschedule Modal */}
      {rescheduleTarget && (
        <div
          className="admin-modal-backdrop"
          onClick={() => setRescheduleTarget(null)}
          role="dialog"
          aria-modal="true"
          aria-label="Reschedule appointment"
        >
          <div className="admin-modal" onClick={(e) => e.stopPropagation()}>
            <div className="admin-modal-header">
              <h2>Reschedule {rescheduleTarget.bookingId}</h2>
              <button
                type="button"
                className="modal-close-btn"
                onClick={() => setRescheduleTarget(null)}
                aria-label="Close modal"
              >
                <FiX />
              </button>
            </div>
            <p className="reschedule-patient-line">
              Patient: <strong>{rescheduleTarget.patientName}</strong> ({rescheduleTarget.phoneNumber})
            </p>
            <form className="reschedule-form" onSubmit={handleRescheduleSubmit}>
              <label className="admin-field">
                <span>New Appointment Date</span>
                <div className="admin-input-wrap">
                  <FiCalendar className="input-icon" />
                  <input
                    type="date"
                    min={getTodayIso()}
                    value={rescheduleDate}
                    onChange={(e) => setRescheduleDate(e.target.value)}
                    required
                  />
                </div>
              </label>

              <label className="admin-field">
                <span>New Preferred Time</span>
                <div className="admin-input-wrap">
                  <FiClock className="input-icon" />
                  <input
                    type="text"
                    value={rescheduleTime}
                    onChange={(e) => setRescheduleTime(e.target.value)}
                    placeholder="e.g. 11:30 AM"
                    maxLength={30}
                    required
                  />
                </div>
              </label>

              <div className="quick-time-chips">
                {QUICK_TIMES.map((slot) => (
                  <button
                    key={slot}
                    type="button"
                    className={`time-chip ${rescheduleTime === slot ? 'selected' : ''}`}
                    onClick={() => setRescheduleTime(slot)}
                  >
                    {slot}
                  </button>
                ))}
              </div>

              <div className="admin-modal-footer">
                <button
                  type="button"
                  className="admin-btn-outline"
                  onClick={() => setRescheduleTarget(null)}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="btn btn-primary"
                  disabled={busyBookingId === rescheduleTarget.bookingId}
                >
                  {busyBookingId === rescheduleTarget.bookingId
                    ? 'Saving...'
                    : 'Save & Update Google Sheet'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};

export default AdminDashboard;
