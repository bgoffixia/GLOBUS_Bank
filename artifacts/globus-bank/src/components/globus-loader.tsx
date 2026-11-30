import "./globus-loader.css";

type GlobusLoaderProps = {
  fullScreen?: boolean;
  label?: string;
};

export function GlobusLoader({
  fullScreen = false,
  label = "Loading DUTSTAR",
}: GlobusLoaderProps) {
  return (
    <div
      className={`globus-loader ${fullScreen ? "globus-loader--fullscreen" : ""}`}
      role="status"
      aria-live="polite"
      aria-label={label}
    >
      <div className="globus-loader__stage" aria-hidden="true">
        <span className="globus-loader__orbit globus-loader__orbit--gold">
          <i />
        </span>
        <span className="globus-loader__orbit globus-loader__orbit--blue">
          <i />
        </span>
        <span className="globus-loader__mark" role="img" aria-label="DUTSTAR BANK">🏦</span>
      </div>
      <div className="globus-loader__wordmark" aria-hidden="true">
        <span className="globus-loader__wordmark-name">DUTSTAR</span>
        <span className="globus-loader__wordmark-bank">BANK</span>
        <span className="globus-loader__wordmark-tagline">BANKING MADE SMARTER</span>
      </div>
      <p className="globus-loader__label">{label}</p>
    </div>
  );
}
