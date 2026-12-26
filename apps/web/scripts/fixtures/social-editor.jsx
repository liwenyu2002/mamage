import React from 'react';
import { createAppRoot } from '../../src/createAppRoot';
import AiNewsWriter from '../../src/AiNewsWriter';
import { MEDIA_STUDIO_PLATFORMS, isSocialChannel } from '../../src/utils/mediaPlatforms';
import '../../src/global.css';

const channel = MEDIA_STUDIO_PLATFORMS.find(item => item.path === location.pathname);
if (!isSocialChannel(channel?.key)) throw new Error('Expected a social editor route');

createAppRoot().render(<AiNewsWriter initialChannelKey={channel.key}
  currentUser={{ id: 71, permissions: ['ai.generate'] }} workspaceId={82} />);
