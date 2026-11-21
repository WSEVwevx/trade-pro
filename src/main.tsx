import { createRoot } from 'react-dom/client';
import '@fontsource-variable/inter';
import '@fontsource-variable/jetbrains-mono';
import './styles/app.css';
import App from './App';

createRoot(document.getElementById('root')!).render(<App />);

// Installable app: the service worker caches the app shell for offline use and shows push notifications.
// Only in the built app (the dev server serves changing, unhashed files).
if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => { navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch((e) => console.warn('[sw] registration failed', e)); });
}
