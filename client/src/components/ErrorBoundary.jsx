import { Component, useState } from 'react';

/**
 * ErrorBoundary — catches React errors in its subtree and forwards them
 * to /api/client-errors for Hermes reporting.
 */
export class ErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { hasError: false, error: null, errorInfo: null };
  }

  static getDerivedStateFromError(error) {
    return { hasError: true, error };
  }

  componentDidCatch(error, errorInfo) {
    this.setState({ errorInfo });
    this.reportError(error, errorInfo);
  }

  async reportError(error, errorInfo) {
    try {
      const route = typeof window !== 'undefined' ? window.location.pathname : 'unknown';
      const timestamp = new Date().toISOString();
      const userAgent = typeof navigator !== 'undefined' ? navigator.userAgent : 'unknown';

      await fetch('/api/client-errors', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message: error.message || 'React ErrorBoundary caught an error',
          stack: error.stack,
          route,
          timestamp,
          userAgent,
          componentStack: errorInfo.componentStack,
          service: 'dataanalyst-pro-frontend',
        }),
      });
    } catch (_) {
      // Fail silently — never crash while trying to report a crash
    }
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="error-boundary">
          <h2>Something went wrong.</h2>
          <details style={{ whiteSpace: 'pre-wrap' }}>
            {this.state.error.message}
            <br />
            {this.state.errorInfo.componentStack}
          </details>
          <button onClick={() => window.location.reload()}>Reload page</button>
        </div>
      );
    }

    return this.props.children;
  }
}

/**
 * Hook-based ErrorBoundary for functional components.
 */
export function useErrorBoundary() {
  const [error, setError] = useState(null);

  const reset = () => setError(null);

  if (error) {
    return {
      hasError: true,
      error,
      reset,
    };
  }

  return {
    hasError: false,
    error: null,
    reset,
    captureError: (err) => {
      setError(err);
      const route = typeof window !== 'undefined' ? window.location.pathname : 'unknown';
      const timestamp = new Date().toISOString();
      const userAgent = typeof navigator !== 'undefined' ? navigator.userAgent : 'unknown';

      fetch('/api/client-errors', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message: err.message || 'React error captured',
          stack: err.stack,
          route,
          timestamp,
          userAgent,
          service: 'dataanalyst-pro-frontend',
        }),
      }).catch(() => {}); // Fail silently
    },
  };
}
