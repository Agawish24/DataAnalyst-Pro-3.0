import { createContext, useContext, useState, useEffect } from 'react';
import api from '../api/client';

const AuthContext = createContext(null);

const clearStoredSession = () => {
  delete api.defaults.headers.common.Authorization;
  localStorage.removeItem('token');
  localStorage.removeItem('refreshToken');
  localStorage.removeItem('user');
};

export const AuthProvider = ({ children }) => {
  const [user, setUser] = useState(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;

    const restoreSession = async () => {
      const token = localStorage.getItem('token');
      const refreshToken = localStorage.getItem('refreshToken');
      if (!token && !refreshToken) {
        if (!cancelled) setLoading(false);
        return;
      }

      try {
        if (!token && refreshToken) {
          const refreshed = await api.post('/auth/refresh', { refreshToken });
          if (!refreshed.data?.token) throw new Error('Invalid refresh response');
          localStorage.setItem('token', refreshed.data.token);
        }
        const response = await api.get('/auth/me');
        if (!response.data?.id) throw new Error('Invalid session response');
        localStorage.setItem('user', JSON.stringify(response.data));
        if (!cancelled) setUser(response.data);
      } catch {
        clearStoredSession();
        if (!cancelled) setUser(null);
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    restoreSession();
    return () => { cancelled = true; };
  }, []);

  const login = async (email, password) => {
    const response = await api.post('/auth/login', { email, password });
    if (!response.data?.token || !response.data?.user) {
      throw new Error('Invalid login response');
    }
    localStorage.setItem('token', response.data.token);
    if (response.data.refreshToken) {
      localStorage.setItem('refreshToken', response.data.refreshToken);
    }
    localStorage.setItem('user', JSON.stringify(response.data.user));
    setUser(response.data.user);
    return response.data.user;
  };

  const register = async (name, email, password) => {
    const response = await api.post('/auth/register', { name, email, password });
    if (!response.data?.token || !response.data?.user) {
      throw new Error('Invalid registration response');
    }
    localStorage.setItem('token', response.data.token);
    if (response.data.refreshToken) {
      localStorage.setItem('refreshToken', response.data.refreshToken);
    }
    localStorage.setItem('user', JSON.stringify(response.data.user));
    setUser(response.data.user);
    return response.data.user;
  };

  const logout = () => {
    clearStoredSession();
    setUser(null);
  };

  const updateUser = (updatedUser) => {
    if (!user || !updatedUser || typeof updatedUser !== 'object') return;
    const merged = { ...user, ...updatedUser };
    localStorage.setItem('user', JSON.stringify(merged));
    setUser(merged);
  };

  return (
    <AuthContext.Provider value={{ user, loading, login, register, logout, updateUser }}>
      {children}
    </AuthContext.Provider>
  );
};

// The context hook is intentionally colocated with its provider.
// eslint-disable-next-line react-refresh/only-export-components
export const useAuth = () => useContext(AuthContext);
