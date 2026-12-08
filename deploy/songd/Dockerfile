# The song downloader's runtime: ffmpeg, Demucs and USDB Syncer. No code of
# ours — songd.py and its scripts are mounted at /app, pushed by deploy.sh,
# so a deploy updates the service without a rebuild, exactly like gapd.
#
# Two virtualenvs, because they cannot share one: Demucs runs on torch 2.0
# with numpy < 2, and USDB Syncer needs numpy >= 2.2. songd calls Demucs as a
# command, never imports it.
#
# setuptools < 81: Demucs still imports pkg_resources, which 81 removed.
#
# About 4 GB, nearly all of it torch. CPU only.
FROM python:3.12-slim-trixie

RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg ca-certificates libglib2.0-0t64 \
 && rm -rf /var/lib/apt/lists/*

RUN pip install --no-cache-dir uv==0.12.13
ENV UV_PYTHON_INSTALL_DIR=/opt/python UV_LINK_MODE=copy UV_NO_CACHE=1

RUN uv venv -p 3.11 /opt/demucs \
 && VIRTUAL_ENV=/opt/demucs uv pip install \
      --index-url https://download.pytorch.org/whl/cpu \
      --extra-index-url https://pypi.org/simple \
      --index-strategy unsafe-best-match \
      torch==2.0.1 torchaudio==2.0.2 demucs==4.0.1 soundfile "numpy<2" "setuptools<81"

# The model's weights, baked in: the first job should not wait on a download,
# and the container runs as a user with no writable home in the image.
ENV TORCH_HOME=/opt/torch
RUN /opt/demucs/bin/python -c "from demucs.pretrained import get_model; get_model('htdemucs')" \
 && chmod -R a+rX /opt/torch

RUN uv venv -p 3.12 /opt/songd \
 && VIRTUAL_ENV=/opt/songd uv pip install usdb_syncer==0.26.0 \
 && QT_QPA_PLATFORM=offscreen /opt/songd/bin/python -c \
      "from usdb_syncer import SongId, download_options, settings, usdb_scraper, song_loader; from PySide6 import QtCore; QtCore.QCoreApplication([])"

ENV QT_QPA_PLATFORM=offscreen PYTHONUNBUFFERED=1
CMD ["/opt/songd/bin/python", "-s", "/app/songd.py"]
