// The in-app support strip (support-widget spec/ask.md). A quiet card under the session buttons, never a modal,
// never while a session runs. It makes no network request: Support opens the checkout in the system browser.
import React, { useEffect, useRef } from 'react';
import { Animated, AccessibilityInfo, StyleSheet, Text, TouchableOpacity, View } from 'react-native';

const TEXT = 'PulseLibre is free and open source. Support it and get an e-book.';

const SupportAsk = ({ isDark, onSupport, onLater, onNever }) => {
  const opacity = useRef(new Animated.Value(0)).current;
  const c = isDark ? DARK : LIGHT;

  useEffect(() => {
    let alive = true;
    AccessibilityInfo.isReduceMotionEnabled()
      .catch(() => false)
      .then(reduced => {
        if (!alive) return;
        if (reduced) opacity.setValue(1);
        else Animated.timing(opacity, { toValue: 1, duration: 160, useNativeDriver: true }).start();
      });
    return () => {
      alive = false;
    };
  }, [opacity]);

  return (
    <Animated.View
      style={[styles.box, { opacity, backgroundColor: c.well, borderColor: c.rule }]}
      accessibilityLabel="Support"
      accessibilityLiveRegion="polite"
    >
      <Text style={[styles.text, { color: c.fg }]}>{TEXT}</Text>
      <View style={styles.row}>
        <TouchableOpacity
          style={[styles.yes, { borderColor: c.accent }]}
          onPress={onSupport}
          accessibilityRole="button"
        >
          <Text style={[styles.yesText, { color: c.accent }]}>Support</Text>
        </TouchableOpacity>
        <TouchableOpacity style={styles.later} onPress={onLater} accessibilityRole="button">
          <Text style={[styles.laterText, { color: c.mid }]}>Not now</Text>
        </TouchableOpacity>
      </View>
      <TouchableOpacity style={styles.never} onPress={onNever} accessibilityRole="button">
        <Text style={[styles.neverText, { color: c.mid }]}>Don&apos;t ask again</Text>
      </TouchableOpacity>
    </Animated.View>
  );
};

// Tokens of the checkout's PulseLibre entry (server/config/apps.json), not new colours.
const LIGHT = { well: '#FFFFFF', fg: '#1F2937', mid: '#4B5563', rule: '#D1D5DB', accent: '#2563EB' };
const DARK = { well: '#1A1F2E', fg: '#E5E7EB', mid: '#9CA3AF', rule: '#374151', accent: '#60A5FA' };

const styles = StyleSheet.create({
  box: { marginTop: 16, padding: 14, borderRadius: 12, borderWidth: 1 },
  text: { fontSize: 14, lineHeight: 20 },
  row: { flexDirection: 'row', alignItems: 'center', marginTop: 10 },
  yes: {
    minHeight: 44,
    paddingHorizontal: 20,
    borderWidth: 2,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
  },
  yesText: { fontSize: 14, fontWeight: '700' },
  later: { minHeight: 44, paddingHorizontal: 16, justifyContent: 'center' },
  laterText: { fontSize: 14, textDecorationLine: 'underline' },
  never: { minHeight: 32, justifyContent: 'center', alignSelf: 'flex-start', marginTop: 4 },
  neverText: { fontSize: 13, textDecorationLine: 'underline' },
});

export default SupportAsk;
