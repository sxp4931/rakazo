import { useLingui } from "@lingui/react/macro";
import { searchBotTemplates } from "@rakazo/core";
import { useQuery } from "@tanstack/react-query";
import { useFocusEffect, useRouter } from "expo-router";
import { useCallback, useDeferredValue, useState } from "react";
import { StyleSheet, Text, TextInput } from "react-native";
import { BotTemplateIcon } from "../../components/bots/bot-template-icon";
import { SettingsGroup, SettingsRow } from "../../components/settings/settings-group";
import { SettingsScreen } from "../../components/settings/settings-screen";
import { LoadFailure } from "../../components/ui/load-failure";
import { LoadingIndicator } from "../../components/ui/loading-indicator";
import { useSpaceChanges } from "../../lib/api/roster-signals";
import { errorText } from "../../lib/api/user-error";
import { botTemplateCopy } from "../../lib/bots/bot-template-copy";
import { native, useMobileTokens, useThemedStyles } from "../../lib/native/native";
import { queryClient, rpcQuery } from "../../lib/query/query";

/** Ready-made bots; each one's page shows an example of what it sends. */
export default function BotTemplatesScreen() {
  const router = useRouter();
  const styles = useThemedStyles(createStyles);
  const tokens = useMobileTokens();
  const { t } = useLingui();
  const [search, setSearch] = useState("");
  const deferredSearch = useDeferredValue(search.trim());
  const templates = useQuery(rpcQuery("bots/templates"), queryClient);
  const { refetch } = templates;
  useSpaceChanges("botTemplates", refetch, true);
  const open = (id: string) => router.push({ pathname: "/bot-template", params: { id } });
  const list = (templates.data ?? []).map((template) => ({
    ...template,
    ...botTemplateCopy(template),
  }));
  const hits = searchBotTemplates(list, deferredSearch);
  const groups = [
    {
      key: "built-in",
      label: undefined,
      hits: hits.filter((hit) => !hit.template.community),
    },
    {
      key: "shared",
      label: t`Shared on this server`,
      hits: hits.filter((hit) => hit.template.community),
    },
  ];

  // A bot made from a template, or deleted since, changes what each one opens.
  useFocusEffect(
    useCallback(() => {
      void refetch();
    }, [refetch]),
  );

  return (
    <SettingsScreen contentContainerStyle={styles.content}>
      {templates.error && !templates.data ? (
        <LoadFailure
          message={errorText(templates.error, t`Could not load templates`)}
          onRetry={() => void refetch()}
        />
      ) : null}
      {templates.isPending ? <LoadingIndicator accessibilityLabel={t`Loading…`} /> : null}
      {list.length ? (
        <TextInput
          accessibilityLabel={t`Search bots`}
          placeholder={t`Search bots`}
          value={search}
          onChangeText={setSearch}
          autoCapitalize="none"
          autoCorrect={false}
          clearButtonMode="while-editing"
          placeholderTextColor={tokens.mutedForeground}
          style={[styles.search, { backgroundColor: native.fill, color: tokens.foreground }]}
        />
      ) : null}
      {deferredSearch && hits.length === 0 ? (
        <Text style={[styles.empty, { color: tokens.mutedForeground }]}>{t`No matching bots`}</Text>
      ) : null}
      {groups.map((group) =>
        group.hits.length ? (
          <SettingsGroup key={group.key} label={group.label}>
            {group.hits.map((hit) => {
              const { template } = hit;
              const { name, summary } = template;
              const detail =
                deferredSearch && hit.snippet && hit.field !== "name" && hit.field !== "summary"
                  ? hit.snippet
                  : summary;
              return (
                <SettingsRow
                  key={template.id}
                  testID="bot-template-row"
                  accessibilityRole="button"
                  title={name}
                  detail={detail}
                  leading={<BotTemplateIcon id={template.id} />}
                  chevron="right"
                  onPress={() => open(template.id)}
                />
              );
            })}
          </SettingsGroup>
        ) : null,
      )}
    </SettingsScreen>
  );
}

function createStyles() {
  return StyleSheet.create({
    content: { padding: 16, gap: 14 },
    search: { borderRadius: 11, padding: 14, fontSize: 16 },
    empty: { fontSize: 15, textAlign: "center", paddingVertical: 24 },
  });
}
