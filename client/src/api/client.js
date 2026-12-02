import axios from 'axios';

const api = axios.create({
  baseURL: '/api',
  timeout: 30000,
});

// Match browser-side timeouts to the longer-running backend ML request budgets.
const endpointTimeouts = [
  [/^\/automl(?:\/|$)/, 210000],
  [/^\/benchmarks(?:\/|$)/, 210000],
  [/^\/(?:explainable-ai|causal)(?:\/|$)/, 150000],
  [/^\/business-questions\/analyze(?:\/|$)/, 45000],
  [/^\/synthetic\/generate(?:\/|$)/, 90000],
  [/^\/scenarios\/(?:monte-carlo|run)(?:\/|$)/, 90000],
  [/^\/analytics\/[^/]+\/(?:regression|clustering|classification|root-cause)$/, 45000],
  [/^\/analytics\/[^/]+\/(?:forecast|prescriptive)$/, 90000],
  [/^\/analytics\/[^/]+\/prophet$/, 150000],
  [/^\/analytics\/[^/]+\/outliers$/, 25000],
];

api.interceptors.request.use(config => {
  const requestPath = String(config.url || '').split('?')[0];
  const matchedTimeout = endpointTimeouts.find(([pattern]) => pattern.test(requestPath))?.[1];
  if (matchedTimeout && (config.timeout == null || config.timeout === api.defaults.timeout)) {
    config.timeout = matchedTimeout;
  }
  const token = localStorage.getItem('token');
  if (token) config.headers.Authorization = `Bearer ${token}`;
  return config;
});

const clearSession = () => {
  delete api.defaults.headers.common.Authorization;
  localStorage.removeItem('token');
  localStorage.removeItem('refreshToken');
  localStorage.removeItem('user');
  if (window.location.pathname !== '/login') {
    window.location.assign('/login');
  }
};

let refreshPromise = null;

api.interceptors.response.use(
  response => response,
  async error => {
    const originalRequest = error.config;
    const requestUrl = originalRequest?.url || '';
    const isAuthEndpoint = ['/auth/login', '/auth/register', '/auth/refresh']
      .some(path => requestUrl.includes(path));

    if (error.response?.status !== 401 || !originalRequest ||
        originalRequest._retry || isAuthEndpoint) {
      return Promise.reject(error);
    }

    const refreshToken = localStorage.getItem('refreshToken');
    if (!refreshToken) {
      clearSession();
      return Promise.reject(error);
    }

    originalRequest._retry = true;
    if (!refreshPromise) {
      refreshPromise = axios.post(
        '/auth/refresh',
        { refreshToken },
        { baseURL: '/api', timeout: 10000 }
      ).then(response => {
        const newToken = response.data?.token;
        if (!newToken) throw new Error('Refresh response did not include an access token');
        localStorage.setItem('token', newToken);
        if (response.data.refreshToken) {
          localStorage.setItem('refreshToken', response.data.refreshToken);
        }
        api.defaults.headers.common.Authorization = `Bearer ${newToken}`;
        return newToken;
      }).catch(refreshError => {
        clearSession();
        throw refreshError;
      }).finally(() => {
        refreshPromise = null;
      });
    }

    try {
      const newToken = await refreshPromise;
      originalRequest.headers = originalRequest.headers || {};
      originalRequest.headers.Authorization = `Bearer ${newToken}`;
      return api(originalRequest);
    } catch (refreshError) {
      return Promise.reject(refreshError);
    }
  }
);

export default api;
