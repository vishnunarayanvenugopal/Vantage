import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'app.vantage.personal',
  appName: 'Vantage',
  webDir: 'dist',
  ios: {
    contentInset: 'automatic',
    allowsLinkPreview: false,
    scrollEnabled: true
  },
  server: {
    iosScheme: 'capacitor',
    androidScheme: 'https'
  }
};

export default config;
