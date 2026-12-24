import React from 'react';
import Layout from '@theme/Layout';
import Heading from '@theme/Heading';
import VerificationMatrix from '../components/VerificationMatrix/VerificationMatrix';

export default function VerificationPage(): JSX.Element {
  return (
    <Layout
      title="Verification Status"
      description="Which blueprints have an automated test run on record, and which do not.">
      <main style={{ minHeight: '100vh', padding: '3.5rem 1rem 6rem 1rem' }}>
        <div className="container" style={{ maxWidth: '1200px' }}>
          {/* Header */}
          <div style={{ textAlign: 'center', marginBottom: '2.5rem' }}>
            <Heading as="h1" style={{ fontSize: '2.8rem', fontWeight: 800, letterSpacing: '-0.03em' }}>
              Verification Status
            </Heading>
            <p style={{ color: '#64748b', fontSize: '1.1rem', maxWidth: '780px', margin: '0 auto', lineHeight: 1.6 }}>
              Green means the blueprint’s Docker stack passed its latest nightly run. Blue means its tests run in CI on every push. Grey means a test is described, but no run is on record.
            </p>
          </div>

          {/* Verification Matrix Component */}
          <VerificationMatrix />
        </div>
      </main>
    </Layout>
  );
}
