import { Component } from 'react';
import type { ErrorInfo, ReactNode } from 'react';
import { AlertTriangle, Download, RefreshCw, RotateCcw } from 'lucide-react';

interface ErrorBoundaryProps {
  children: ReactNode;
  onExportEmergency?: () => void;
}

interface ErrorBoundaryState {
  error: Error | null;
  componentStack: string | null;
}

/**
 * Top-level React error boundary preventing uncaught render exceptions from
 * blanking the workbench without giving the user a recovery path.
 */
export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null, componentStack: null };

  static getDerivedStateFromError(error: Error): Partial<ErrorBoundaryState> {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('[MolStudio] Uncaught UI error:', error, info.componentStack);
    if (info.componentStack) this.setState({ componentStack: info.componentStack });
  }

  private handleReset = () => {
    this.setState({ error: null, componentStack: null });
  };

  private handleReload = () => {
    if (typeof window !== 'undefined') window.location.reload();
  };

  render(): ReactNode {
    if (!this.state.error) return this.props.children;
    const message = this.state.error.message || 'An unexpected rendering error occurred.';
    const details = this.state.componentStack
      ? `${message}\n\nComponent stack:${this.state.componentStack}`
      : message;
    return (
      <div role="alert" data-testid="error-boundary" className="ms-error-screen">
        <div className="ms-error-card">
          <div className="ms-error-card__header">
            <span className="ms-error-card__icon" aria-hidden="true">
              <AlertTriangle size={16} strokeWidth={1.75} />
            </span>
            <div className="ms-error-card__titles">
              <h1>Interface error</h1>
              <p>Your session may still be recoverable.</p>
            </div>
          </div>
          <details className="ms-error-card__details">
            <summary>Error details</summary>
            <pre>{details}</pre>
          </details>
          <div className="ms-error-card__actions">
            {this.props.onExportEmergency && (
              <button
                type="button"
                className="ms-btn ms-btn--primary"
                onClick={this.props.onExportEmergency}
              >
                <Download size={14} strokeWidth={1.75} aria-hidden="true" />
                Export Project Backup
              </button>
            )}
            <button type="button" className="ms-btn" onClick={this.handleReset}>
              <RotateCcw size={14} strokeWidth={1.75} aria-hidden="true" />
              Try Recovering UI
            </button>
            <button type="button" className="ms-btn" onClick={this.handleReload}>
              <RefreshCw size={14} strokeWidth={1.75} aria-hidden="true" />
              Reload Page
            </button>
          </div>
        </div>
      </div>
    );
  }
}
