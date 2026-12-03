import type { Metadata } from "next";

export const metadata: Metadata = {
  alternates: { canonical: "/impressum" },
  robots: { index: false },
  title: "Legal Notice",
};

export default function LegalNoticePage() {
  return (
    <main>
      <header className="hero">
        <h1 className="hero-title">Legal Notice</h1>
      </header>

      <section className="card">
        <h2 className="form-section-heading">Operator</h2>
        <p>[Full legal name]</p>
        <address>
          [Street and building number]<br />
          [Postal code and city]<br />
          [Country]
        </address>
      </section>

      <section className="card">
        <h2 className="form-section-heading">Contact</h2>
        <p><a href="mailto:kaspalinks@protonmail.com">kaspalinks@protonmail.com</a></p>
      </section>
    </main>
  );
}
