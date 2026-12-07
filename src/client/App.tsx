import { CatalogPage } from './pages/CatalogPage';
import { MetadataPage } from './pages/MetadataPage';
import { PutioPage } from './pages/PutioPage';
import { ServedPage } from './pages/ServedPage';
import { Link, Route, Routes, useLocation } from 'react-router-dom';
import { LocalPage } from './pages/LocalPage';
export function App() {
  const { pathname } = useLocation();
  const sectionLink = (to: string, label: string, grouped = false) => {
    const active = to === '/' ? pathname === '/' || pathname.startsWith('/browse') : pathname === to || pathname.startsWith(`${to}/`);
    return <Link to={to} aria-current={active ? 'page' : undefined} className={`${grouped ? '' : 'rounded'} px-3 py-2 text-xs transition-colors ${active ? 'bg-[#3c3836] text-[#ebdbb2]' : 'text-[#928374] hover:bg-[#32302f] hover:text-[#bdae93]'}`}>{label}</Link>;
  };
  return <>
    <nav aria-label="Sections" className="mx-auto flex max-w-3xl flex-wrap items-center gap-2 px-5 pt-8 sm:px-8">
      {sectionLink('/', 'Local')}
      <div role="group" aria-label="put.io files" className="inline-flex overflow-hidden rounded border border-[#504945] bg-[#2e2c29] divide-x divide-[#504945]">
        {sectionLink('/put.io', 'put.io', true)}
        {sectionLink('/served', 'Served', true)}
      </div>
      {sectionLink('/metadata', 'Metadata')}
      {sectionLink('/catalog', 'Catalog')}
    </nav>
    <Routes>
      <Route path="/catalog" element={<CatalogPage />} />
      <Route path="/put.io/*" element={<PutioPage />} />
      <Route path="/metadata" element={<MetadataPage />} />
      <Route path="/served" element={<ServedPage />} />
      <Route path="*" element={<LocalPage />} />
    </Routes>
  </>;
}

