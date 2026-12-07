import { useState } from 'react';

type Candidate = { url: string; label: string };
export function CoverImage({ candidates, alt, className }: { candidates: Candidate[]; alt: string; className: string }) {
  const unique = candidates.filter((candidate, index) => candidate.url && candidates.findIndex(other => other.url === candidate.url) === index);
  // A changed metadata URL starts a fresh attempt rather than retaining a past failure.
  return <CoverAttempt key={unique.map(candidate => candidate.url).join('|')} candidates={unique} alt={alt} className={className} />;
}
function CoverAttempt({ candidates, alt, className }: { candidates: Candidate[]; alt: string; className: string }) {
  const [index, setIndex] = useState(0);
  const candidate = candidates[index];
  return candidate ? <img src={`/api/covers?url=${encodeURIComponent(candidate.url)}`} alt={alt} title={candidate.label} loading="lazy" onError={() => setIndex(value => value + 1)} className={className} />
    : <div role="img" aria-label={`${alt} unavailable`} title="Cover unavailable" className={`${className} flex items-center justify-center border border-[#504945] bg-[#282828] text-[#665c54]`}>▤</div>;
}
