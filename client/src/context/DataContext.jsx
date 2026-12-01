import { createContext, useContext, useState, useCallback, useRef } from 'react';
import api from '../api/client';
import toast from 'react-hot-toast';

const DataContext = createContext(null);

export const DataProvider = ({ children }) => {
  const [datasets, setDatasets] = useState([]);
  const [activeDataset, setActiveDataset] = useState(null);
  const [loading, setLoading] = useState(false);
  const fetchingRef = useRef(false);
  const shownErrorRef = useRef(false);
  const requestGenRef = useRef(0);

  const fetchDatasets = useCallback(async () => {
    if (fetchingRef.current) return;
    const gen = requestGenRef.current;
    fetchingRef.current = true;
    try {
      setLoading(true);
      const res = await api.get('/datasets');
      if (requestGenRef.current !== gen) return; // ignore responses from an earlier generation (e.g. after logout)
      setDatasets(res.data);
      shownErrorRef.current = false;
    } catch {
      if (!shownErrorRef.current) {
        shownErrorRef.current = true;
        toast.error('Failed to load datasets');
      }
    } finally {
      setLoading(false);
      fetchingRef.current = false;
    }
  }, []);

  const uploadDataset = async (file, name) => {
    const formData = new FormData();
    formData.append('file', file);
    if (name) formData.append('name', name);
    const res = await api.post('/datasets/upload', formData);
    setDatasets(prev => [res.data, ...prev]);
    return res.data;
  };

  const deleteDataset = async (id) => {
    await api.delete(`/datasets/${id}`);
    setDatasets(prev => prev.filter(d => d.id !== id));
    if (String(activeDataset?.id) === String(id)) setActiveDataset(null);
  };

  const clearDatasets = useCallback(() => {
      requestGenRef.current += 1;
      fetchingRef.current = false; // reset fetch lock so the next user's fetch can proceed
      setDatasets([]);
      setActiveDataset(null);
    }, []);

  const selectDataset = async (dataset) => {
    const id = typeof dataset === 'number' ? dataset : dataset?.id;
    if (!id) { setActiveDataset(null); return; }
    const gen = requestGenRef.current;
    try {
      const res = await api.get(`/datasets/${id}`);
      if (requestGenRef.current !== gen) return; // ignore responses from an earlier generation (e.g. after logout)
      setActiveDataset(res.data);
    } catch {
      if (requestGenRef.current === gen) {
        setActiveDataset(null);
        toast.error('Unable to load the selected dataset');
      }
    }
  };

  return (
    <DataContext.Provider value={{ datasets, activeDataset, selectedDataset: activeDataset, loading, fetchDatasets, uploadDataset, deleteDataset, selectDataset, setActiveDataset, clearDatasets }}>
      {children}
    </DataContext.Provider>
  );
};

// The context hook is intentionally colocated with its provider.
// eslint-disable-next-line react-refresh/only-export-components
export const useData = () => useContext(DataContext);
