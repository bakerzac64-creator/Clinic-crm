export default function Forbidden() {
  return (
    <div className="auth">
      <div className="card">
        <h1>Not available for your role</h1>
        <p className="muted">Ask the clinic owner if you need access to this screen.</p>
        <a href="/">Back to start</a>
      </div>
    </div>
  );
}
