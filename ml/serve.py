"""Private inference endpoint for shadow or explicitly enabled active policy."""

from __future__ import annotations

import hmac
import json
import os
from contextlib import asynccontextmanager
from pathlib import Path

import numpy as np
import pandas as pd
from catboost import CatBoostClassifier, CatBoostRegressor
from fastapi import FastAPI, Header, HTTPException

from exit_train import EXIT_FEATURES
from features import FEATURES, decision_features, signal_to_row
from train import fit_tabpfn

_bundle: dict | None = None
_exit_bundle: dict | None = None


@asynccontextmanager
async def lifespan(_: FastAPI):
    global _bundle
    if os.environ.get("MODEL_HIT_BACKEND", "catboost") != "catboost":
        # Resolve the optional checkpoint before accepting requests with a short deadline.
        _bundle = load_bundle(Path(os.environ.get("MODEL_DIR", "data/model")))
    yield


app = FastAPI(title="Scanny private model", docs_url=None, redoc_url=None, openapi_url=None, lifespan=lifespan)


def authorize(authorization: str | None) -> None:
    expected = os.environ.get("MODEL_INFERENCE_TOKEN")
    if not expected:
        raise HTTPException(status_code=503, detail="Model authentication is not configured")
    if not isinstance(authorization, str) or not hmac.compare_digest(
            authorization.encode(), f"Bearer {expected}".encode()):
        raise HTTPException(status_code=401, detail="Unauthorized")


def load_bundle(path: Path) -> dict:
    manifest = json.loads((path / "manifest.json").read_text())
    if manifest["features"] != list(FEATURES):
        raise ValueError("Training feature contract differs from the scorer")
    backend = os.environ.get("MODEL_HIT_BACKEND", "catboost")
    if backend == "tabpfn_v2":
        if not isinstance(manifest["report"]["tabpfn_v2"], dict):
            raise ValueError("Train with --tabpfn before selecting tabpfn_v2")
        with np.load(path / "tabpfn_context.npz", allow_pickle=False) as context:
            hit = fit_tabpfn(pd.DataFrame(context["x"], columns=FEATURES), context["y"])
        manifest["model_version"] += "-tabpfn-v2"
    elif backend == "catboost":
        hit = CatBoostClassifier()
        hit.load_model(str(path / "hit.cbm"))
    else:
        raise ValueError("Unknown MODEL_HIT_BACKEND")
    rug = CatBoostClassifier()
    rug.load_model(str(path / "rug.cbm"))
    returns = CatBoostRegressor()
    returns.load_model(str(path / "return.cbm"))
    return {"manifest": manifest, "hit": hit, "rug": rug, "return": returns, "backend": backend}


@app.post("/score")
def score(signal: dict, authorization: str | None = Header(default=None)) -> dict:
    authorize(authorization)
    global _bundle
    if _bundle is None:
        path = Path(os.environ.get("MODEL_DIR", "data/model"))
        if not (path / "manifest.json").exists():
            raise HTTPException(status_code=503, detail="No trained model")
        _bundle = load_bundle(path)
    try:
        row = signal_to_row(signal)
        x = decision_features(pd.DataFrame([row]))
        hit_x = x.fillna(-1) if _bundle["backend"] == "tabpfn_v2" else x
        hit_probability = float(_bundle["hit"].predict_proba(hit_x)[0, 1])
        rug_probability = float(_bundle["rug"].predict_proba(x)[0, 1])
        expected_return = float(_bundle["return"].predict(x)[0])
    except (KeyError, TypeError, ValueError) as error:
        raise HTTPException(status_code=400, detail="Invalid signal") from error
    decision = "BUY" if hit_probability >= 0.5 and rug_probability < 0.5 and expected_return > 0 else "SKIP"
    return {"decision": decision, "score": round(hit_probability * 100, 3),
            "modelVersion": _bundle["manifest"]["model_version"],
            "hitProbability": hit_probability, "rugProbability": rug_probability,
            "expectedReturn": expected_return}


@app.post("/score-exit")
def score_exit(observation: dict, authorization: str | None = Header(default=None)) -> dict:
    authorize(authorization)
    global _exit_bundle
    if _exit_bundle is None:
        path = Path(os.environ.get("MODEL_DIR", "data/model"))
        if not (path / "exit_manifest.json").exists():
            raise HTTPException(status_code=503, detail="No trained exit model")
        manifest = json.loads((path / "exit_manifest.json").read_text())
        model = CatBoostClassifier()
        model.load_model(str(path / "exit_peak.cbm"))
        _exit_bundle = {"manifest": manifest, "model": model}
    try:
        features = pd.DataFrame([{name: observation.get(name) for name in EXIT_FEATURES}],
                                columns=EXIT_FEATURES).apply(pd.to_numeric, errors="coerce")
        probability = float(_exit_bundle["model"].predict_proba(features)[0, 1])
    except (TypeError, ValueError) as error:
        raise HTTPException(status_code=400, detail="Invalid exit observation") from error
    return {"recommendation": "SELL" if probability >= 0.7 else "HOLD",
            "nearAthProbability": probability,
            "modelVersion": _exit_bundle["manifest"]["model_version"]}
