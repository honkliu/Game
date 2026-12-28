import { render } from 'preact';
import { App } from './components/App';
import { startStore } from './store';
import { startSettingsStore } from './settings_store';
import { SettingsPage } from './components/SettingsPage';
import './styles.css';

const mode = document.body.dataset.mode;
if (mode === 'settings') startSettingsStore();
else startStore();
render(mode === 'settings' ? <SettingsPage /> : <App />, document.getElementById('app')!);
