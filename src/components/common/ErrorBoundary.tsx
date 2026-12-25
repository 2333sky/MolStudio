import { Component } from 'react';
import type { ErrorInfo, ReactNode } from 'react';

interface ErrorBoundaryProps {
  children: ReactNode;
  onExportEmergency?: () => void;
}

interface ErrorBoundaryState {
  error: Error | null;
}

/**
 * Top-level React error boundary preventing uncaught render exceptions from
 * blanking the workbench without giving the user a recovery path.
 */
export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('[MolStudio] Uncaught UI error:', error, info.componentStack);
  }

  private handleReset = () => {
    this.setState({ error: null });
  };

  private handleReload = () => {
    if (typeof window !== 'undefined') window.location.reload();
  };

  render(): ReactNode {
    if (!this.state.error) return this.props.children;
    const message = this.state.error.message || 'An unexpected rendering error occurred.';
    return (
      <div
        role="alert"
        data-testid="error-boundary"
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          minHeight: '100vh',
          padding: '24px',
          background: '#f8fafc',
          color: '#0f172a',
          fontFamily: 'system-ui, -apple-system, sans-serif',
        }}
      >
        <div
          style={{
            maxWidth: '520px',
            width: '100%',
            background: '#ffffff',
            border: '1px solid #cbd5e1',
            borderRadius: '10px',
            padding: '24px',
            boxShadow: '0 8px 24px rgba(15, 23, 42, 0.08)',
          }}
        >
          <h2 style={{ margin: '0 0 8px', fontSize: '18px' }}>MolStudio encountered an unexpected error</h2>
          <p style={{ margin: '0 0 16px', fontSize: '13px', color: '#475569', lineHeight: 1.5 }}>
            The user interface failed to render. Your session state in memory may still be recoverable.
          </p>
          <pre
            style={{
              margin: '0 0 16px',
              padding: '10px 12px',
              background: '#f1f5f9',
              borderRadius: '6px',
              fontSize: '12px',
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-word',
              color: '#b91c1c',
            }}
          >
            {message}
          </pre>
          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
            {this.props.onExportEmergency && (
              <button
                type="button"
                className="ms-btn ms-btn--primary"
                onClick={this.props.onExportEmergency}
              >
                Export Project Backup
              </button>
            )}
            <button type="button" className="ms-btn" onClick={this.handleReset}>
              Try Recovering UI
            </button>
            <button type="button" className="ms-btn" onClick={this.handleReload}>
              Reload Page
            </button>
          </div>
        </div>
      </div>
    );
  }
}
