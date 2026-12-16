/**
 * Copyright 2026 Arm Limited
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     https://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import * as React from 'react';
import { Tooltip } from 'antd';
import { WarningOutlined } from '@ant-design/icons';

/** Displays a compact warning with its full message available on hover or keyboard focus. */
export const SettingsWarningIcon = ({ message, tabIndex }: { message: string; tabIndex?: number }) => (
    <Tooltip trigger={['hover', 'focus']} title={<span className='settings-warning-tooltip'>{message}</span>}>
        <span role='status' aria-label={message} className='settings-warning settings-warning-icon' tabIndex={tabIndex}>
            <WarningOutlined aria-hidden='true' />
        </span>
    </Tooltip>
);
