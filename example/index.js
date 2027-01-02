import React, { useEffect, useState } from 'react';
import { AppRegistry, Linking, Platform, Settings } from 'react-native';
import App from './src/App';
import Bench from './src/Bench';
import HooksDemo from './src/HooksDemo';
import { name as appName } from './app.json';

// Benchmark mode (see src/Bench.tsx). iOS: launch arguments `-bench 1 -benchFile ...`.
// Android: deep link tinyasrbench://run?file=session.wav&seconds=192
// App test hooks on Android: tinyasrbench://app?freshDownload=1&modeIndex=0&prompt=Zerodha
function iosBenchParams() {
  if (Platform.OS !== 'ios' || !Settings.get('bench')) return null;
  return {
    file: Settings.get('benchFile'),
    seconds: Number(Settings.get('benchSeconds')),
    model: Settings.get('benchModel'),
    languages: Settings.get('benchLanguages'),
    language: Settings.get('benchLanguage'),
    prompt: Settings.get('prompt'),
    fast: Settings.get('benchFast') ? '1' : undefined,
    cancelMs: Number(Settings.get('benchCancelMs')) || undefined,
    initLanguage: Settings.get('benchInitLanguage'),
    initLanguages: Settings.get('benchInitLanguages'),
    scenario: Settings.get('benchScenario'),
  };
}

function Root() {
  const [bench, setBench] = useState(iosBenchParams);
  const [appProps, setAppProps] = useState({});
  const [checked, setChecked] = useState(Platform.OS === 'ios');
  const [hooks, setHooks] = useState(false);
  useEffect(() => {
    if (Platform.OS !== 'android') return;
    Linking.getInitialURL().then((url) => {
      const q = Object.fromEntries(
        url
          ?.split('?')[1]
          ?.split('&')
          .map((kv) => kv.split('=').map(decodeURIComponent)) ?? []
      );
      if (url?.startsWith('tinyasrbench://app')) {
        setAppProps({
          freshDownload: q.freshDownload === '1',
          modeIndex: Number(q.modeIndex) || 0,
          prompt: q.prompt || undefined,
        });
      } else if (url?.startsWith('tinyasrbench://')) {
        setBench({
          file: q.file,
          seconds: Number(q.seconds),
          model: q.model,
          languages: q.languages,
          language: q.language,
          prompt: q.prompt,
          fgs: q.fgs,
          fast: q.fast,
          cancelMs: Number(q.cancelMs) || undefined,
          initLanguage: q.initLanguage,
          initLanguages: q.initLanguages,
          scenario: q.scenario,
        });
      }
      setChecked(true);
    });
  }, []);
  if (!checked) return null;
  if (bench?.scenario === 'hooks') return <HooksDemo test={bench} />;
  if (bench) return <Bench {...bench} />;
  // The same dictation screen written with useModel() and useTranscription()
  if (hooks) return <HooksDemo onBack={() => setHooks(false)} />;
  return <App {...appProps} onOpenHooks={() => setHooks(true)} />;
}

AppRegistry.registerComponent(appName, () => Root);
