import React from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import './styles.css';
import './views.css';
import './workbench.css';
import './simple.css';
import './insights.css';
import './project-compare.css';
import './quick-switcher.css';

createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
