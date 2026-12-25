// Must stay first: installs Nitro UI runtime globals (`fetch`, timers, `crypto`).
import "./platform/globals.ts";
import { Component, type ReactNode } from "react";
import { registerApp, ScrollView, ScrollViewContent, Text } from "nitro-ui-renderer";
import { App } from "./App.tsx";

function FailureScreen(props: { readonly error: unknown }) {
  const error = props.error;
  const text =
    error instanceof Error
      ? `${error.name}: ${error.message}\n\n${error.stack ?? ""}`
      : String(error);
  return (
    <ScrollView layout={{ flex: 1 }} style={{ background: "#09090B" }}>
      <ScrollViewContent layout={{ padding: 20, paddingTop: 80, gap: 12 }}>
        <Text fontWeight="bold" color="#F87171" fontSize={18}>
          Grace failed to start
        </Text>
        <Text fontSize={12} color="#E4E4E7">
          {text}
        </Text>
      </ScrollViewContent>
    </ScrollView>
  );
}

class ErrorBoundary extends Component<{ readonly children: ReactNode }, { error: unknown }> {
  override state: { error: unknown } = { error: undefined };
  static getDerivedStateFromError(error: unknown) {
    return { error };
  }
  override render() {
    return this.state.error === undefined ? (
      this.props.children
    ) : (
      <FailureScreen error={this.state.error} />
    );
  }
}

function Root() {
  return (
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  );
}

registerApp(Root);
