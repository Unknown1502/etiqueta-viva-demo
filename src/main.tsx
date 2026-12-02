import { render } from 'preact';
import { App } from './App';
import '../css/app.css';

const root = document.getElementById('app');
if (root === null) throw new Error('missing #app');
// index.html carries a static loading line for the time before this bundle runs. Preact renders into the container without
// removing nodes it did not create, so that line used to stay below the app on every page. Clear it before the first render;
// after that, loading text appears only while an operation is actually pending (App and Reader).
root.textContent = '';
render(<App />, root);

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    void navigator.serviceWorker.register('./service-worker.js', { scope: './' });
  });
}
