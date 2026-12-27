import React, { useEffect, useState } from 'react';
import { AppRegistry, Linking, Platform, Settings } from 'react-native';
import App from './src/App';
import Bench from './src/Bench';
import { name as appName } from './app.json';

// Benchmark mode (see src/Bench.tsx). iOS: launch arguments `-bench 1 -benchFile ...`.
// Android: deep link whispersttbench://run?file=session.wav&seconds=192
function iosBenchParams() {
  if (Platform.OS !== 'ios' || !Settings.get('bench')) return null;
  return {
    file: Settings.get('benchFile'),
    seconds: Number(Settings.get('benchSeconds')),
    model: Settings.get('benchModel'),
    languages: Settings.get('benchLanguages'),
  };
}

function Root() {
  const [bench, setBench] = useState(iosBenchParams);
  const [checked, setChecked] = useState(Platform.OS === 'ios');
  useEffect(() => {
    if (Platform.OS !== 'android') return;
    Linking.getInitialURL().then((url) => {
      if (url?.startsWith('whispersttbench://')) {
        const q = Object.fromEntries(
          url
            .split('?')[1]
            ?.split('&')
            .map((kv) => kv.split('=').map(decodeURIComponent)) ?? []
        );
        setBench({
          file: q.file,
          seconds: Number(q.seconds),
          model: q.model,
          languages: q.languages,
        });
      }
      setChecked(true);
    });
  }, []);
  if (!checked) return null;
  return bench ? <Bench {...bench} /> : <App />;
}

AppRegistry.registerComponent(appName, () => Root);
