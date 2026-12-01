import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router';

import { App } from './App';
import { loadDataSource } from './data/source';
import './styles/tokens.css';
import './styles/base.css';

const container = document.getElementById('root');
if (container === null) throw new Error('missing #root element');

const source = await loadDataSource();

createRoot(container).render(
  <StrictMode>
    <BrowserRouter>
      <App source={source} />
    </BrowserRouter>
  </StrictMode>,
);
