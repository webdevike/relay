import { useRef, useState } from "react";
import { Redirect, useRouter } from "expo-router";
import { TextInput, View } from "react-native";
import { Screen } from "@/ui/Screen";
import { Text } from "@/ui/Text";
import { Banner } from "@/ui/Banner";
import { Button } from "@/ui/Button";
import { radii, spacing, type, useColors, useScheme } from "@/theme";
import { loginClientInfo, saveSignedInHost } from "@/connection";
import { signIn } from "@/connection/login";
import { MANAGED_LOGIN } from "@/connection/managed-login";

/** Sign in to a Relay server (a managed one) with the account its owner made for you. Only in bundles built with EXPO_PUBLIC_MANAGED_LOGIN=1. */
export default function SignInRoute() {
  return MANAGED_LOGIN ? <SignIn /> : <Redirect href="/" />;
}

function SignIn() {
  const colors = useColors();
  const scheme = useScheme();
  const router = useRouter();
  const [server, setServer] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const userRef = useRef<TextInput>(null);
  const passwordRef = useRef<TextInput>(null);

  const submit = () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    const info = loginClientInfo();
    void signIn({ server, username, password, deviceName: info.deviceName, appVersion: info.appVersion })
      .then(async (outcome) => {
        if (outcome.kind === "error") {
          setError(outcome.message);
          return;
        }
        setPassword("");
        await saveSignedInHost(outcome.host);
        router.dismissAll();
      })
      .catch(() => {
        setError("Could not save this server. Try again.");
      })
      .finally(() => {
        setBusy(false);
      });
  };

  const field = {
    ...type.body,
    color: colors.text,
    backgroundColor: colors.surface,
    borderRadius: radii.md,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.md,
  };

  return (
    <Screen title="Sign in" scroll>
      <View style={{ paddingHorizontal: spacing.xl, paddingVertical: spacing.lg, gap: spacing.md }}>
        <Text variant="body" color="textMuted">
          Enter the server address and the username and password you were given.
        </Text>
        <TextInput
          value={server}
          onChangeText={setServer}
          onSubmitEditing={() => userRef.current?.focus()}
          placeholder="Server, for example relay.example.com"
          placeholderTextColor={colors.textFaint}
          accessibilityLabel="Server address"
          keyboardAppearance={scheme}
          autoCapitalize="none"
          autoCorrect={false}
          keyboardType="url"
          returnKeyType="next"
          style={field}
        />
        <TextInput
          ref={userRef}
          value={username}
          onChangeText={setUsername}
          onSubmitEditing={() => passwordRef.current?.focus()}
          placeholder="Username"
          placeholderTextColor={colors.textFaint}
          accessibilityLabel="Username"
          keyboardAppearance={scheme}
          autoCapitalize="none"
          autoCorrect={false}
          textContentType="username"
          returnKeyType="next"
          style={field}
        />
        <TextInput
          ref={passwordRef}
          value={password}
          onChangeText={setPassword}
          onSubmitEditing={submit}
          placeholder="Password"
          placeholderTextColor={colors.textFaint}
          accessibilityLabel="Password"
          keyboardAppearance={scheme}
          autoCapitalize="none"
          autoCorrect={false}
          secureTextEntry
          textContentType="password"
          returnKeyType="go"
          style={field}
        />
        {error !== null && <Banner tone="danger" message={error} />}
        <Button label="Sign in" onPress={submit} loading={busy} disabled={busy} />
      </View>
    </Screen>
  );
}
