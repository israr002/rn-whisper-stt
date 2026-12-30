import React, { useEffect, useState } from 'react';
import { AppRegistry, Linking, Platform, Settings } from 'react-native';
import App from './src/App';
import Bench from './src/Bench';
import { name as appName } from './app.json';

// Benchmark mode (see src/Bench.tsx). iOS: launch arguments `-bench 1 -benchFile ...`.
// Android: deep link whispersttbench://run?file=session.wav&seconds=192
// App test hooks on Android: whispersttbench://app?freshDownload=1&modeIndex=0&prompt=Zerodha
function iosBenchParams() {
  if (Platform.OS !== 'ios' || !Settings.get('bench')) return null;
  return {
    file: Settings.get('benchFile'),
    seconds: Number(Settings.get('benchSeconds')),
    model: Settings.get('benchModel'),
    languages: Settings.get('benchLanguages'),
    language: Settings.get('benchLanguage'),
  };
}

function Root() {
  const [bench, setBench] = useState(iosBenchParams);
  const [appProps, setAppProps] = useState({});
  const [checked, setChecked] = useState(Platform.OS === 'ios');
  useEffect(() => {
    if (Platform.OS !== 'android') return;
    Linking.getInitialURL().then((url) => {
      const q = Object.fromEntries(
        url
          ?.split('?')[1]
          ?.split('&')
          .map((kv) => kv.split('=').map(decodeURIComponent)) ?? []
      );
      if (url?.startsWith('whispersttbench://app')) {
        setAppProps({
          freshDownload: q.freshDownload === '1',
          modeIndex: Number(q.modeIndex) || 0,
          prompt: q.prompt || undefined,
        });
      } else if (url?.startsWith('whispersttbench://')) {
        setBench({
          file: q.file,
          seconds: Number(q.seconds),
          model: q.model,
          languages: q.languages,
          language: q.language,
          fgs: q.fgs,
        });
      }
      setChecked(true);
    });
  }, []);
  if (!checked) return null;
  return bench ? <Bench {...bench} /> : <App {...appProps} />;
}

AppRegistry.registerComponent(appName, () => Root);
