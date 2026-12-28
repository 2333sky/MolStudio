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
      <div role="alert" data-testid="error-boundary" className="ms-error-screen">
        <div className="ms-error-card">
          <h1>MolStudio encountered an unexpected error</h1>
          <p>
            The user interface failed to render. Your session state in memory may still be recoverable.
          </p>
          <pre>{message}</pre>
          <div className="ms-error-card__actions">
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
