import { createContext, useContext, useState, useCallback, useRef } from 'react';
import api from '../api/client';
import toast from 'react-hot-toast';

const DataContext = createContext(null);

const getRequestFailure = (error) => ({
  status: error?.response?.status ?? null,
  message: error?.response?.data?.error || error?.message || 'Unknown request failure',
});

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
      if (requestGenRef.current !== gen) return;
      setDatasets(res.data);
      shownErrorRef.current = false;
    } catch (error) {
      const failure = getRequestFailure(error);
      console.error('[DataContext] Dataset list request failed', failure);
      if (!shownErrorRef.current) {
        shownErrorRef.current = true;
        toast.error(failure.status ? `Failed to load datasets (HTTP ${failure.status})` : 'Failed to load datasets (network error)');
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
    fetchingRef.current = false;
    setDatasets([]);
    setActiveDataset(null);
  }, []);

  const selectDataset = async (dataset) => {
    const id = typeof dataset === 'number' ? dataset : dataset?.id;
    if (!id) { setActiveDataset(null); return; }
    const gen = requestGenRef.current;
    try {
      const res = await api.get(`/datasets/${id}`);
      if (requestGenRef.current !== gen) return;
      setActiveDataset(res.data);
    } catch (error) {
      if (requestGenRef.current === gen) {
        const failure = getRequestFailure(error);
        console.error('[DataContext] Dataset detail request failed', { datasetId: id, ...failure });
        setActiveDataset(null);
        toast.error(failure.status
          ? `Unable to load selected dataset (HTTP ${failure.status})`
          : 'Unable to load selected dataset (network error)');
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
