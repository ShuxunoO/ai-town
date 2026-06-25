import { Component, type ErrorInfo, type ReactNode } from 'react';

/**
 * Catches render-time errors in its subtree and shows a fallback instead of unmounting the whole app.
 * Used to wrap the Pixi <Stage>: if the renderer fails (e.g. WebGL unavailable in a headless browser),
 * the rest of the UI (side panel, the Locate / Connect buttons) keeps working instead of going blank.
 */
export default class ErrorBoundary extends Component<
  { children: ReactNode; fallback?: ReactNode },
  { hasError: boolean; message?: string }
> {
  constructor(props: { children: ReactNode; fallback?: ReactNode }) {
    super(props);
    this.state = { hasError: false };
  }

  static getDerivedStateFromError(error: Error) {
    return { hasError: true, message: error?.message };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('[ErrorBoundary] caught a render error:', error, info.componentStack);
  }

  render() {
    if (this.state.hasError) {
      return (
        this.props.fallback ?? (
          <div className="flex h-full w-full items-center justify-center p-6 text-center text-sm text-brown-100">
            <div>
              <p className="mb-1 font-semibold">Couldn&apos;t start the game renderer.</p>
              <p className="opacity-80">
                This usually means WebGL is unavailable (e.g. a headless browser). The rest of the
                page still works.
              </p>
              {this.state.message && (
                <p className="mt-2 font-mono text-[10px] opacity-60">{this.state.message}</p>
              )}
            </div>
          </div>
        )
      );
    }
    return this.props.children;
  }
}
