<div align="center">

<!-- Premium Animated Header -->
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/icon.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/icon.svg">
  <img alt="IntroHater Logo" src="docs/icon.svg" width="120" height="120">
</picture>

# ✨ IntroHater

### **The Ultimate Skip Intro Addon for Stremio**

##### *Skip the Boring. Focus on the Story.*

<br/>

<!-- Premium Badge Collection -->
[![Version](https://img.shields.io/badge/version-2.1.0-6366f1?style=for-the-badge&logo=semver&logoColor=white)](https://github.com/introhaterapp/IntroHater/releases)
[![Stremio](https://img.shields.io/badge/Stremio-Addon-7B2BF9?style=for-the-badge&logo=stremio&logoColor=white)](https://stremio.com)
[![License](https://img.shields.io/badge/License-MIT-22c55e?style=for-the-badge&logo=opensourceinitiative&logoColor=white)](LICENSE)

[![GitHub Stars](https://img.shields.io/github/stars/introhaterapp/IntroHater?style=for-the-badge&color=f59e0b&logo=github)](https://github.com/introhaterapp/IntroHater)
[![Docker Pulls](https://img.shields.io/badge/Docker-Ready-2496ED?style=for-the-badge&logo=docker&logoColor=white)](https://hub.docker.com)
[![Node.js](https://img.shields.io/badge/Node.js-20+-339933?style=for-the-badge&logo=nodedotjs&logoColor=white)](https://nodejs.org)

<br/>

<!-- Live Stats Badges -->
<a href="https://introhater.com">
  <img src="https://img.shields.io/badge/dynamic/json?url=https://introhater.com/api/stats&query=$.users&label=ACTIVE%20USERS&style=for-the-badge&color=3b82f6&logo=users" alt="Users">
</a>
<a href="https://introhater.com/catalog.html">
  <img src="https://img.shields.io/badge/🎬_SEGMENTS-260K+-8b5cf6?style=for-the-badge" alt="Segments">
</a>

<br/><br/>

<!-- Quick Links -->
<p>
  <a href="https://introhater.com"><b>🌐 Website</b></a> •
  <a href="https://introhater.com/catalog.html"><b>📚 Catalog</b></a> •
  <a href="https://introhater.com/api.html"><b>📖 API Docs</b></a> •
  <a href="https://introhater.com/leaderboard.html"><b>🏆 Leaderboard</b></a> •
  <a href="https://introhater.com/contribute.html"><b>🤝 Contribute</b></a> •
  <a href="https://introhater.com/profile.html"><b>👤 Profile</b></a>
</p>

<br/>

---

<br/>

<img src="https://introhater.com/assets/waddle-poster-hd.jpg" alt="IntroHater Demo" width="700">

*Experience seamless intro skipping across all your devices*

<br/>

</div>

---

## 🎯 What is IntroHater?

**IntroHater** is a next-generation Stremio addon that **automatically skips intros, outros, and recaps** for movies and TV shows. Unlike basic seeking scripts, IntroHater employs **Smart HLS Proxying** to surgically modify video streams on-the-fly — physically removing unwanted segments before they ever reach your player.

<div align="center">

| 🚀 **Instant** | 🧠 **Intelligent** | 🔒 **Private** |
|:-:|:-:|:-:|
| Zero-delay segment removal with pre-fetched data | Multi-source skip detection with fallback logic | Open source and free |

</div>

---

## ⚡ Key Features

<table>
<tr>
<td width="50%">

### 🎬 Smart HLS Proxy Engine
Our proprietary HLS proxy converts streams and stitches content in real-time to skip intros **seamlessly** — no buffering, no glitches, just pure content.

</td>
<td width="50%">

### 🧠 Layered Skip Detection
```
Priority: IntroHater DB → Chapter Detection
```
The IntroHater database answers first; embedded chapter analysis is the
fallback, so skip data exists for virtually any content.

</td>
</tr>
<tr>
<td width="50%">

### 📺 Universal Compatibility
Works flawlessly across:
- **TV**: Android TV, Samsung Tizen, LG WebOS
- **Mobile**: iOS & Android (VLC/Outplayer)
- **Desktop**: Windows, macOS, Linux

</td>
<td width="50%">

### 🔗 Multi-Debrid Support
Works with **Real-Debrid**, **TorBox**, **Premiumize**, and **AllDebrid**. 

**✨ TorBox Special Feature**: Automatic HLS transcoding for Web Stremio compatibility — no black screens or freezing on browser-based players!

</td>
</tr>
<tr>
<td width="50%">

### 👥 Community-Powered Database
Users contribute skip segments, building an ever-growing library. Your contributions help millions skip intros.

</td>
<td width="50%">

### 🏆 Gamified Leaderboard
Track your contributions, earn ranks, and compete with the community. Every segment submitted counts!

</td>
</tr>
<tr>
<td width="50%">

### 👤 User Profiles Dashboard
View your personal stats, contribution breakdown, and track your achievements with 15+ earnable badges. Monitor your time saved and watch history.

</td>
<td width="50%">

### 🤝 Easy Contribution Portal
Search for any show and submit skip segments in seconds. Report issues with existing segments and help keep the database accurate.

</td>
</tr>
</table>

---

## 🧬 Architecture

<div align="center">

```mermaid
flowchart LR
    subgraph Client["👤 Client"]
        A[🎬 Stremio]
    end
    
    subgraph IntroHater["🎯 IntroHater Server"]
        B[📡 Stream Router]
        C[(Skip Database)]
        D[✂️ HLS Proxy]
    end
    
    subgraph External["☁️ External Scrapers"]
        E[AIOstreams]
        F[Comet / Torrentio]
        G[Debrid Services]
    end
    
    A -->|1. Request| B
    B -->|2. Get Streams| E
    E -->|Fetches from| F
    F -->|Resolves via| G
    B -->|3. Lookup Skips| C
    B -->|4a. With Skip| D
    D -->|Skip Manifest| A
    B -->|4b. No Skip| A
    
    style B fill:#6366f1,stroke:#4f46e5,color:#fff
    style C fill:#22c55e,stroke:#16a34a,color:#fff
    style D fill:#f59e0b,stroke:#d97706,color:#fff
    style E fill:#3b82f6,stroke:#2563eb,color:#fff
```

</div>

### How It Works

1. **📥 Request** — Stremio requests streams from IntroHater
2. **🔄 Fetch** — IntroHater queries your configured scraper (AIOstreams/Comet) — **rate limits handled by external service, not IntroHater!**
3. **🎯 Lookup** — Checks the IntroHater database, then video chapters, for skip timestamps
4. **✂️ Route** — 
   - **With skip data**: Generates HLS manifest that cuts out intros
   - **Without skip data**: Passes stream directly (zero overhead)

---

## 🔌 Skip Data Sources

<div align="center">

| Source | Coverage | Description |
|:------:|:--------:|:------------|
| 📚 **IntroHater Database** | **260,000+** Segments | The IntroHater segment database: community-submitted segments with voting and verification, across 80,000+ episodes |
| 📼 **Chapter Detection** | Automatic | FFprobe analysis of embedded video chapters (fallback) |

</div>

---

## 🚀 Quick Start

### For Users

**Before you start**, you need:

1. **[Stremio](https://www.stremio.com/)** installed (desktop, mobile, or TV)
2. A **debrid** account (Real-Debrid, TorBox, Premiumize, or AllDebrid)
3. **A debrid service** (Real-Debrid, TorBox, Premiumize, or AllDebrid) set up in Stremio. A scraper add-on like [AIOstreams](https://aiostreams.elfhosted.com/stremio/configure) or Comet is optional — any stream source works

IntroHater sits on top of your existing setup — it adds intro skip to the streams you already watch. It is not a standalone scraper.

<div align="center">

[![Install IntroHater](https://img.shields.io/badge/🚀_Install_IntroHater-6366f1?style=for-the-badge&logoColor=white)](https://introhater.com/configure.html)

</div>

**Install flow:** Visit **[introhater.com/configure](https://introhater.com/configure.html)** → make your install link → install to Stremio. Watching needs no IntroHater account or API key; the debrid key belongs to your streaming setup, not to IntroHater.

**On Android TV / Fire Stick (MKV torrents):** pick the **Direct** stream for playback; use **Skip** on desktop for auto-skip.

---

### For Developers

<details>
<summary><b>📦 Local Development Setup</b></summary>
<br/>

#### Prerequisites

- **Node.js** 20+
- **MongoDB** (local or Atlas)
- **FFmpeg** (auto-installed on first run for Windows)

#### Installation

```bash
# Clone the repository
git clone https://github.com/introhaterapp/IntroHater.git
cd IntroHater

# Install dependencies
npm install

# Configure environment
cp .env.example .env
# Edit .env with your settings
```

#### Environment Variables

```env
# Required
MONGODB_URI=mongodb://localhost:27017/introhater

# Optional
OMDB_API_KEY=your_omdb_key      # For poster fetching
ADMIN_PASSWORD=your_admin_pwd    # For admin panel access
PORT=7005                        # Default: 7005
```

#### Run

```bash
# Development
npm start

# Server runs at http://localhost:7005
```

</details>

<details>
<summary><b>🐳 Docker Deployment</b></summary>
<br/>

#### Quick Start with Docker Compose (Recommended)

The easiest way to run IntroHater locally with MongoDB:

```bash
# Start everything (MongoDB + IntroHater)
docker-compose up -d

# View logs
docker-compose logs -f introhater

# Stop
docker-compose down
```

The app will be available at `http://localhost:7005`

#### Manual Docker Build

```bash
# Build
docker build -t introhater .

# Run
docker run -d \
  -p 7005:7005 \
  -e MONGODB_URI=mongodb://host.docker.internal:27017/introhater \
  --name introhater \
  introhater
```

Or use `render.yaml` for one-click deployment to Render.com.

</details>

<details>
<summary><b>☁️ Cloud Deployment (Render/Railway)</b></summary>
<br/>

**Production** (`introhater.com`) is self-hosted on Oracle Cloud behind [Cloudflare](https://cloudflare.com). A `render.yaml` for [Render](https://render.com) is kept in the repo as a fallback deploy option.

To deploy your own instance:

1. Fork this repository
2. Connect to [Render.com](https://render.com) or [Railway.app](https://railway.app)
3. Set environment variables
4. Deploy!

</details>

---

## 📺 IntroHater for Jellyfin

Watching in **Jellyfin** instead of Stremio? There is a plugin for that —
it is a Media Segments provider for Jellyfin 10.10 and newer, and it lives
in this repository: [`jellyfin-provider/`](jellyfin-provider/).

**What it does:** for each episode or movie in your Jellyfin library, the
plugin looks up the item's IMDb-based ID in the same IntroHater community
database and hands the segment times to Jellyfin through its Media
Segments API. Jellyfin clients then show their **built-in Skip button** —
no audio fingerprinting, no local analysis, and nothing about playback is
modified.

**Why it matters:** the Stremio addon works by cutting streams as they
pass through, which cannot touch files some players refuse to splice
(MKV files on TV apps are the known case). Jellyfin plays your local
files itself, so the plugin's approach works there too — your own library,
MKV included, gets real skipping.

**Install (about a minute):**

1. In Jellyfin: **Dashboard → Plugins → Repositories** → add a repository
   with the URL **`https://introhater.com/jellyfin-repo.json`**
2. **Dashboard → Plugins → Catalog** → install **IntroHater**, then
   restart Jellyfin
3. **Dashboard → Libraries** → enable **IntroHater** under each library's
   **Media Segment Providers**, then run the Media Segment Scan task

Your items need IMDb IDs from normal metadata scanning. The plugin works
out of the box with a built-in public read-only key; for your own
rate-limit budget you can paste a personal API key (from the
[API console](https://introhater.com/api-keys.html)) into the plugin's
settings. Full details: [`jellyfin-provider/README.md`](jellyfin-provider/README.md).

---

## 🧩 More clients

The same database also powers native clients for other players. The
Jellyfin provider above lives in this repo; the rest are maintained
alongside it and published as GitHub Releases here.

| Client | What it does | Get it |
|--------|--------------|--------|
| **Stremio Enhanced plugin** | Adds skipping inside the Stremio Enhanced app | [Release](https://github.com/introhaterapp/IntroHater/releases/tag/introhater-enhanced-v1.0.0) |
| **Emby plugin** | Media Segments provider for Emby servers | [Release](https://github.com/introhaterapp/IntroHater/releases/tag/emby-provider-v1.0.0.0) |
| **Kodi add-on** | Skip prompts/buttons in Kodi | [Release](https://github.com/introhaterapp/IntroHater/releases/tag/kodi-addon-v1.0.0) |
| **mpv script** | Automatic skipping in mpv | [Release](https://github.com/introhaterapp/IntroHater/releases/tag/mpv-script-v1.0.0) |
| **npm package** | `introhater` client library for Node integrations | [npm](https://www.npmjs.com/package/introhater) |

---

## 📡 API Reference

IntroHater exposes a RESTful API for integration and data access.

<div align="center">

| Endpoint | Method | Description |
|:---------|:------:|:------------|
| `/api/stats` | `GET` | Global statistics (users, segments, time saved) |
| `/api/leaderboard` | `GET` | Top contributors ranking |
| `/api/catalog` | `GET` | Searchable skip segment catalog |
| `/api/activity` | `GET` | Live feed of recent contributions |
| `/api/v1/segments/:videoId` | `GET` | Get skip segments for a specific video |

</div>

API overview: **[introhater.com/api.html](https://introhater.com/api.html)** · Full reference: **[introhater.com/api-docs/](https://introhater.com/api-docs/)**

---

## 📊 Project Stats

<div align="center">

| Metric | Value |
|:------:|:-----:|
| **Active Users** | Growing Community |
| **Skip Segments** | 260,000+ |
| **Supported Shows** | Thousands |
| **Time Saved** | Counting... |

</div>

---

## 🛠️ Tech Stack

<div align="center">

![Node.js](https://img.shields.io/badge/Node.js-339933?style=flat-square&logo=nodedotjs&logoColor=white)
![Express](https://img.shields.io/badge/Express-000000?style=flat-square&logo=express&logoColor=white)
![MongoDB](https://img.shields.io/badge/MongoDB-47A248?style=flat-square&logo=mongodb&logoColor=white)
![FFmpeg](https://img.shields.io/badge/FFmpeg-007808?style=flat-square&logo=ffmpeg&logoColor=white)
![Docker](https://img.shields.io/badge/Docker-2496ED?style=flat-square&logo=docker&logoColor=white)

</div>

- **Backend**: Node.js + Express
- **Database**: MongoDB (with optimized indexes)
- **Media Processing**: FFmpeg / FFprobe
- **Stremio SDK**: Official `stremio-addon-sdk`
- **Security**: Helmet, HPP, Rate Limiting, XSS Protection

---

## 🤝 Contributing

We welcome contributions from the community! Here's how you can help:

1. **🐛 Report Bugs** — Open an issue with detailed reproduction steps
2. **💡 Suggest Features** — Share your ideas for improvements
3. **📝 Submit Skip Segments** — Use the [Contribute Portal](https://introhater.com/contribute.html) to add missing data
4. **👤 Track Your Stats** — View your achievements and progress on your [Profile](https://introhater.com/profile.html)
5. **🔧 Code Contributions** — Fork, develop, and submit a PR

<div align="center">

[![Contribute Skip Segments](https://img.shields.io/badge/🤝_Contribute_Segments-6366f1?style=for-the-badge)](https://introhater.com/contribute.html)
[![Contributing Guide](https://img.shields.io/badge/Read_Contributing_Guide-22c55e?style=for-the-badge)](docs/CONTRIBUTING.md)

</div>

---

## 📜 License

<div align="center">

**Code: MIT License** — free and open source (see `LICENSE`).
**Segment data: ODbL v1.0** — attribute IntroHater (see `docs/LICENSE`).

Made with ❤️ by the **IntroHater Community**

---

<br/>

<a href="https://introhater.com">
  <img src="https://img.shields.io/badge/🌐_Try_IntroHater_Now-6366f1?style=for-the-badge&logoColor=white" alt="Try IntroHater">
</a>

<br/><br/>

**⭐ Star this repo if IntroHater saves you time!**

</div>
