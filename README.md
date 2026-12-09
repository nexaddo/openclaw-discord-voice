# OpenClaw Discord Voice Integration

Real-time voice chat integration for OpenClaw, enabling voice conversations with AI agents in Discord.

## Features

- 🎤 **Speech-to-Text**: OpenAI Whisper API for accurate transcription
- 🔊 **Text-to-Speech**: ElevenLabs nova voice for natural responses
- 🎵 **Discord Voice**: Full Discord.js voice integration
- ⚡ **Low Latency**: <3 second response times
- 🤖 **Agent Integration**: Seamless connection to OpenClaw agent system

## Status

🚧 **In Development** - Working toward a live Discord voice pilot

## Architecture

- **Voice Extension Plugin**: Core voice connection and audio handling
- **STT Pipeline**: Whisper API integration with Voice Activity Detection
- **TTS Pipeline**: ElevenLabs streaming synthesis
- **Command Interface**: `/voice join`, `/voice leave`, `/voice status`

## Development

This project uses a multi-agent development approach:

- **Planning Agent** (Phi-3 Mini): Research and architecture
- **Implementation Agent** (Haiku 4.5): TDD-based development
- **Code Review Agent** (Gemma3): Quality assurance

See the [implementation plan](docs/implementation-plan.md) for the remaining work and release criteria.

## Requirements

- OpenClaw 2026.2.2+
- Node.js 22.12+
- Discord.js with voice support
- OpenAI API key (Whisper)
- ElevenLabs API key

## License

MIT

## Deployment checks

Run `./scripts/deploy.sh staging` to build and smoke-test the image in a temporary local container. The command tags the verified image for the selected environment. It uses port 3000 by default and accepts `DEPLOY_PORT` to change the local port.

Run `./scripts/smoke-test.sh staging https://your-staging-host` to check a running staging service. Staging and production smoke tests require an explicit URL and a ready Discord integration. The local container smoke tests cover the HTTP service while the Discord integration is being wired up.

Copy the applicable `env/*.env.example` to an ignored `env/<environment>.env` and supply settings locally. For an existing Docker deployment, `./scripts/rollback.sh staging` uses the recorded `current` and `previous` image revisions in `.rollback-image`. It verifies the replacement before updating that file. Set `CONTAINER_ENV_FILE` if the deployment uses a different settings file.
