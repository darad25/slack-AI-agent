import pkg from '@slack/bolt';
const { App } = pkg;    // this will help us introduce a slack app instance 
import { WebClient } from '@slack/web-api';   // web client for getting messages from slack
import { ChatGoogleGenerativeAI } from '@langchain/google-genai';   // Google Gemini chat model integration for LangChain
import { ChatPromptTemplate } from '@langchain/core/prompts';    // it will help us with health checks and enpoints
import express from 'express';
import dotenv from 'dotenv';
import axios from 'axios';  // help us make external api requests

import { initDatabase, saveMemberAnalysis, markAsSentToSlack, closeDatabase } from './db.js'

dotenv.config();  // read the config file with our database url

const log = {  // logger utility : it is going to help us log info messages, error messages and debugging messages. 
    info: (msg, ...args) => console.log(`[INFO] ${msg}`, ...args),
    error: (msg, ...args) => console.log(`[ERROR] ${msg}`, ...args),
    debug: (msg, ...args) => process.env.NODE_ENV === "development" && console.log(`[DEBUG] ${msg}`, ...args)
}

class SlackAIAgent {
    constructor() {   // this  initializes all services and wire up event handlers
        this.app = express()  // app instance for the HTTP server 
        this.slack = new App({ // slack bolt app instance using socket mode, so no public URL needed
            token: process.env.SLACK_BOT_TOKEN,
            signingSecret: process.env.SLACK_SIGNING_SECRET,
            socketMode: true,
            appToken: process.env.SLACK_APP_TOKEN
        });
        this.webClient = new WebClient(process.env.SLACK_BOT_TOKEN);   //  standalone slack web client for direct API calls outside of bolt event system 
        this.gemini = new ChatGoogleGenerativeAI({  // initialize the LangChain Google Gemini chat model with low temperature
            model: "gemini-3.5-flash-lite",
            temperature: 0.3,
            apiKey: process.env.GOOGLE_API_KEY || process.env.GEMINI_API_KEY,
            json: true
        });
        // slack event listener, listen for things such as when someone joins your team or a new member joins a channel
        this.setupSlackEvents();
        this.setupExpress();
    }

    setupSlackEvents() {
        this.slack.event('team_join', async ({ event }) => {
            try {
                log.info(`New member joined: ${event.user.real_name ||
                    event.user.name}`)
                const userInfo = await this.getUserInfo(event.user.id);
                await this.analyzeAndPostMember(userInfo);
            } catch (error) {
                log.error('Error processing team_join:', error.message);
            }
        });

        this.slack.event('member_joined_channel', async ({ event }) => {
            try {
                if (event.channel_type === 'C') {  //  we are processing public channels with type C and skip DM and private channels, 
                    log.info(`Member ${event.user} joined channel ${event.channel}`)
                    const userInfo = await this.getUserInfo(event.user);
                    await this.analyzeAndPostMember(userInfo)
                }
            } catch (error) {
                log.error('Error processing member_joined_channel:', error.message)
            }
        });
        this.slack.error(async (error) => log.error('Slack error:', error.message))
    }

    setupExpress() {
        this.app.use(express.json());

        this.app.get('/health', (req, res) => {
            res.json({ status: 'healthy', timestamp: new Date().toISOString() });
        })

        if (process.env.NODE_ENV === 'development') {
            this.app.post('/test/analyze-member', async (req, res) => {
                try {
                    const { memberInfo } = req.body;
                    if (!memberInfo) return res.status(400).json({ error: 'memberInfo is required' })
                    const analysis = await this.analyzeAndPostMember(memberInfo);
                    res.json({ success: true, analysis, timestamp: new Date().toISOString() });
                } catch (error) {
                    log.error('Test analysis error:', error.message)
                    res.status(500).json({ error: 'Analysis failed', message: error.message })
                }
            });
        }

        this.app.use((err, req, res, next) => {
            log.error('Express error', err.message)
            res.status(500).json({ error: 'Internal server error' })
        })
    }

    async getUserInfo(userId) {
        const result = await this.webClient.users.info({ user: userId });
        const user = result.user;

        return {
            id: user.id,
            name: user.real_name || user.name,
            username: user.name,
            email: user.profile?.email,
            title: user.profile?.title,
            timezone: user.tz,
            profile: {
                firstName: user.profile?.first_name,
                lastName: user.profile?.last_name,
                statusText: user.profile?.status_text
            }
        };
    }

    async analyzeAndPostMember(memberInfo) {
        let analysisId = null;
        try {
            log.info(`Processing member: ${memberInfo.name}`)
            const researchData = await this.doBasicResearch(memberInfo);
            const analysis = await this.analyzeWithAI(memberInfo, researchData);
            log.info(`Saving analysis to database for ${memberInfo.name}`);
            analysisId = await saveMemberAnalysis(memberInfo, analysis, researchData);
            await this.postAnalysisToChannel(memberInfo, analysis, researchData);

            if (analysisId) {
                await markAsSentToSlack(analysisId);
            }
        } catch (error) {
            log.error(`Error processing ${memberInfo.name}:`, error.message);
            if (analysisId) {
                log.info(`Analysis ${analysisId} saved to database but not sent to Slack due to error`);
            }
            throw error;
        }
    }

    // gathers publicly available info about the member, like company website or Github
    async doBasicResearch(memberInfo) {
        const results = [];

        try {
            if (memberInfo.email && !this.isPersonalEmail(memberInfo.email)) {
                const domain = memberInfo.email.split('@')[1];
                const companyInfo = await this.getCompanyInfo(domain);
                if (companyInfo) results.push(companyInfo);

                if (memberInfo.name) {
                    const githubInfo = await this.getGitHubInfo(memberInfo.name);
                    if (githubInfo) results.push(githubInfo);
                }
            }
        } catch (error) {
            log.error('Research error:', error.message);
        }
        return results;
    }

    async getCompanyInfo(domain) {
        try {
            const response = await axios.get(`https://www.${domain}`, {
                timeout: 5000,
                headers: { 'User-Agent': 'Mozilla/5.0' }
            });

            const titleMatch = response.data.match(/<title>(.*?)<\/title>/i)
            const title = titleMatch ? titleMatch[1] : `Company: ${domain}`;

            return {
                url: `https://www.${domain}`,
                title: title,
                content: `Company website for ${domain}`,
                type: 'company'
            }
        } catch (error) {
            log.error(`Could not fetch ${domain}:`, error.message)
            return null;
        }
    }

    async getGitHubInfo(name) {
        try {
            const response = await axios.get(
                `https://api.github.com/search/users?q=${encodeURIComponent(name)}`,
                { timeout: 5000 }
            );

            if (response.data.items && response.data.items.length > 0) {
                const user = response.data.items[0];
                return {
                    url: user.html_url,
                    title: `Github: ${user.login}`,
                    content: `${user.public_repos} public respositories`,
                    type: 'github'
                }
            }
        } catch (error) {
            log.debug('Github search error:', error.message)
        }
        return null;
    }

    async analyzeWithAI(memberInfo, researchData) {     // analyze AI function
        const prompt = ChatPromptTemplate.fromTemplate(
            `Analyze this new community member for fit with our commercial 
            product.
            
            Company: ${process.env.COMPANY_NAME || 'Your Company'}
            Company: ${process.env.COMPANY_PRODUCT || 'Your Product'}
            
            Member: 
            - Name: {name}
            - Email: {email}
            - Title: {title}

            Research Data: 
            {research}

            Provide a JSON response with:
            - fitScore (0-100): likelihood they would be interested in our product
            - insights: array of 3-5 key observations
            - recommendations: array of 2-4 engagement suggestions

            Consider job title, company size, technical background and budget
            authority.`
        );

        try {
            const researchSummary = researchData.length > 0
                ? researchData.map(r => `${r.title}: ${r.content}`).join('\n')
                : 'Limited research data available'

            const chain = prompt.pipe(this.gemini);
            const result = await chain.invoke({
                name: memberInfo.name,
                email: memberInfo.email || 'Not provided',
                title: memberInfo.title || 'Not provided',
                research: researchSummary
            });

            const responseText = result.content || result;

            const cleanedResponse =
                responseText.replace(/```json\n?|\n?```/g, '').trim()

            const analysis = JSON.parse(cleanedResponse)
            // so when you fetched all the information that gives use the result, analysis.insights mean give me the insights of this member 

            return {
                fitScore: Math.max(0, Math.min(100, analysis.fitScore || 50)),  // this means it is going to be a fit score 50, if fitScore is not available 
                insights: Array.isArray(analysis.insights) ? analysis.insights : ['Analysis completed'],
                recommendations: Array.isArray(analysis.recommendations) ? analysis.recommendations : ['Follow up recommended']
            }
            // so it throws an error of fitscore 50 when there is no fitscore, network failures / rate limit line 228, Unexpected response type line 238, JSON parse errors line 240,    
        } catch (error) {
            log.error('AI analysis error:', error.message);
            return {
                fitScore: 50,
                insights: ['Unable to complete full analysis'],
                recommendations: ['Manual review recommended']
            }
        }
    }

    async postAnalysisToChannel(member, analysis, researchData) {
        const color = analysis.fitScore >= 80 ? '#36a64f'
            : analysis.fitScore >= 60 ? '#ffb84d'
                : analysis.fitScore >= 40 ? '#ff9500' : '#ff4444';

        const blocks = [
            {
                type: 'header',
                text: { type: 'plain_text', text: `🔎 New Member: ${member.name}` }
            },
            {
                type: 'section',
                fields: [
                    { type: 'mrkdwn', text: `*Fit Score:* ${analysis.fitScore}/100` },
                    { type: 'mrkdwn', text: `*Email:* ${member.email || 'Not provided'}` },
                    { type: 'mrkdwn', text: `*Title:* ${member.title || 'Not provided'}` },
                ]
            }
        ];

        if (analysis.insights.length > 0) {
            blocks.push({
                type: 'section',
                text: {
                    type: 'mrkdwn',
                    text: `*Insights:*\n${analysis.insights.map(i =>
                        `• ${i}`).join('\n')}`
                }
            })
        }

        if (analysis.recommendations.length > 0) {
            blocks.push({
                type: 'section',
                text: {
                    type: 'mrkdwn',
                    text: `*Recommendations:*\n${analysis.recommendations.map(i =>
                        `• ${i}`).join('\n')}`
                }
            })
        }

        blocks.push({
            type: 'context',
            elements: [
                {
                    type: 'mrkdwn',
                    text: ` 📊 Analyzed: ${new Date().toISOString()}`
                }
            ]
        });

        await this.webClient.chat.postMessage({
            channel: process.env.SLACK_PRIVATE_CHANNEL_ID,
            text: `New Member Analysis: ${member.name} (${analysis.fitScore}/100)`,
            //  blocks    // this handles headers, insights and recommendations text display 
            attachments: [
                {
                    color: color,
                    blocks: blocks,
                }
            ]
        });

        log.info(`Posted analysis for ${member.name} to Slack`);
    }

    isPersonalEmail(email) {
        const personalDomains = ['gmail.com', 'yahoo.com', 'hotmail.com', 'outlook.com', 'icloud.com'];
        const domain = email.split('@')[1]?.toLowerCase();
        return personalDomains.includes(domain);
    }

    async start() {
        try {
            log.info(' 🗄️ Initilazing database...')
            await initDatabase()

            const port = process.env.PORT || 3000;
            this.server = this.app.listen(port, () => {
                log.info(`🚀 Express server running on port ${port} `);
            })

            await this.slack.start();
            log.info('⚡Slack bot connected')

            log.info('🎉 Slack bot connected')

            if (process.env.NODE_ENV === 'development') {
                log.info(`Test endpoint: POST http://localhost:${port}/test/analyze-member`)
            }

        } catch (error) {
            log.error('Failed to start:', error.message)
            process.exit(1)
        }
    }

    // shutting down all services
    async stop() {
        log.info('Shutting down...')
        try {
            await this.slack.stop()
            if (this.server) {
                await new Promise(resolve => this.server.close(resolve));
            }
            // stop the postgress sql
            await closeDatabase();
            log.info('Stopped successfully')
        } catch (error) {
            log.error('Shutdown error:', error.message)
        }
        process.exit(0)
    }
}

const agent = new SlackAIAgent()

process.on('SIGINT', () => agent.stop());  // LISTENING FOR CONTROL C TO SHUTDOWM AGENT    
process.on('SIGTERM', () => agent.stop()); // LISTENING FOR TERMINATION SIGNAL FROM DOCKER TO RENDER 

agent.start().catch(error => {
    console.error('Startup failed', error.message);
    process.exit(1)
})

export default agent