import { render } from 'preact';
import { App } from './components/App';
import { startStore } from './store';
import { startSettingsStore } from './settings_store';
import { SettingsPage } from './components/SettingsPage';
import { RoomPage } from './components/RoomCall';
import './styles.css';

const mode = document.body.dataset.mode;
if (mode === 'settings') startSettingsStore();
// A call page talks only to its room server; it has no shell bridge.
else if (mode !== 'room') startStore();
render(mode === 'settings' ? <SettingsPage /> : mode === 'room' ? <RoomPage /> : <App />, document.getElementById('app')!);
